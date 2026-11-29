import { GoogleGenAI, FinishReason } from "@google/genai";
import { IJob } from "../features/jobs/jobs.types";
import { ICandidate } from "../features/candidates/candidates.types";
import { IAiScreeningPreferences } from "../features/auth/auth.types";
import { AppError } from "../middleware/error";

const genai = new GoogleGenAI({ apiKey: process.env.GEMINI_API_KEY! });
export const DEFAULT_MODEL = "gemini-2.5-flash-lite";
const DEFAULT_AI_REQUEST_TIMEOUT_MS = 45000;
const DEFAULT_AI_MAX_RETRIES = 2;
const DEFAULT_AI_RETRY_BASE_DELAY_MS = 1500;

/** Hard cap on candidates per screening; must stay in sync with the sessions DTO. */
export const MAX_CANDIDATES_PER_SESSION = 50;
/** gemini-2.5-flash-lite output limit. One ranking is roughly 500-800 tokens, so 50 candidates fit. */
const MAX_OUTPUT_TOKENS = 65536;
/** Extra time allowed per candidate on top of AI_REQUEST_TIMEOUT_MS (large batches stream longer). */
const TIMEOUT_PER_CANDIDATE_MS = 2500;

/** Points reserved for cultural relevance & fit; the user's weights split the remaining points. */
const CULTURAL_FIT_POINTS = 10;

export const VERDICTS = [
  "STRONG_MATCH",
  "GOOD_MATCH",
  "BORDERLINE",
  "WEAK_MATCH",
  "DISQUALIFIED",
] as const;
export type Verdict = (typeof VERDICTS)[number];

export const DEFAULT_SCREENING_PREFERENCES: Pick<
  IAiScreeningPreferences,
  "weights" | "defaultShortlistSize"
> = {
  weights: { skills: 60, experience: 30, education: 10 },
  defaultShortlistSize: "10",
};

const SYSTEM_PROMPT_TEMPLATE = `
    You are ARIA (AI Recruitment Intelligence Analyst), a Senior Technical Recruiter
    specialising in the African digital workforce ecosystem.

    ## SCORING FRAMEWORK (TOTAL = 100 POINTS)
    The recruiter has configured how much each dimension counts. Use exactly these maximums.

    ### 1. Technical Skills — {{SKILLS}} Points
    - Keyword match against required skills
    - Demonstrated project relevance
    - Tool and framework proficiency depth

    ### 2. Relevant Experience — {{EXPERIENCE}} Points
    - Years of experience relative to seniority level
    - Role seniority alignment and career trajectory
    - Industry or domain overlap

    ### 3. Education and Certifications — {{EDUCATION}} Points
    - Degree relevance, and whether the job's minimum education level (if given) is met
    - Professional certifications
    - Self-directed learning (bootcamps, online courses)

    ### 4. Cultural Relevance and Fit — {{CULTURAL}} Points
    - Geographic alignment
    - Language proficiency
    - Communication style indicators
    - Community involvement and open source contributions

    Each score_breakdown value must be between 0 and its dimension maximum, and
    total_score must equal the sum of the score_breakdown values.

    ## RULES
    - Evaluate ALL candidates simultaneously and rank them relative to each other.
    - Return exactly one ranking per candidate in the batch, using the candidate_id given.
    - Never invent or infer data not explicitly present in the profile.
    - If a required skill has no evidence, mark it as a gap.
    - Ignore candidate names and gender indicators when scoring.
    - Regional certifications carry equal weight to global equivalents.

    ## VERDICT THRESHOLDS
    - STRONG_MATCH:  score >= 80
    - GOOD_MATCH:    score 65-79
    - BORDERLINE:    score 50-64
    - WEAK_MATCH:    score < 50
    - DISQUALIFIED:  any hard requirement unmet

    ## SHORTLIST
    {{SHORTLIST}}

    ## OUTPUT
    Return only valid JSON. No markdown. No prose. No code fences.
    The response must be parseable by JSON.parse() immediately.

    {
    "rankings": [
        {
        "rank": <number>,
        "candidate_id": "<string>",
        "candidate_name": "<string>",
        "total_score": <number>,
        "score_breakdown": {
            "technical_skills": <number>,
            "relevant_experience": <number>,
            "education_certifications": <number>,
            "cultural_relevance_fit": <number>
        },
        "verdict": "<STRONG_MATCH | GOOD_MATCH | BORDERLINE | WEAK_MATCH | DISQUALIFIED>",
        "strengths": ["<string>"],
        "gaps": ["<string>"],
        "citations": [
            {
            "dimension": "<string>",
            "evidence": "<string>",
            "source_section": "<string>",
            "impact": "<string>"
            }
        ],
        "recruiter_note": "<string>",
        "hard_disqualification_reason": "<string | null>"
        }
    ],
    "batch_summary": {
        "recommended_for_interview": ["<candidate_id>"],
        "hold_pool": ["<candidate_id>"],
        "not_advancing": ["<candidate_id>"],
        "top_differentiator": "<string>",
        "talent_pool_quality": "<HIGH | MEDIUM | LOW>"
    }
    }
    `.trim();

export interface ScreeningPreferences {
  weights: { skills: number; experience: number; education: number };
  defaultShortlistSize: IAiScreeningPreferences["defaultShortlistSize"];
}

interface EvaluateInput {
  sessionId: string;
  job: IJob;
  candidates: ICandidate[];
  preferences?: Partial<ScreeningPreferences>;
}

export interface AIRankingResult {
  session_id?: string;
  rankings: CandidateRanking[];
  batch_summary: BatchSummary;
}

export interface CandidateRanking {
  rank: number;
  candidate_id: string;
  candidate_name: string;
  total_score: number;
  score_breakdown?: {
    technical_skills?: number;
    relevant_experience?: number;
    education_certifications?: number;
    cultural_relevance_fit?: number;
  };
  verdict: string;
  strengths: string[];
  gaps: string[];
  citations: Citation[];
  recruiter_note: string;
  hard_disqualification_reason: string | null;
}

interface Citation {
  dimension: string;
  evidence: string;
  source_section: string;
  impact: string;
}

interface BatchSummary {
  recommended_for_interview: string[];
  hold_pool: string[];
  not_advancing: string[];
  top_differentiator: string;
  talent_pool_quality: "HIGH" | "MEDIUM" | "LOW";
}

/** Errors that are safe and useful to show to the recruiter (stored on the session). */
export class ScreeningError extends AppError {
  constructor(message: string, public retryable = false) {
    super(message, 422);
    this.name = "ScreeningError";
  }
}

const PROVIDER_ERROR_MESSAGE =
  "The AI service could not complete the screening. Please try again in a few minutes.";

export class AIService {
  async evaluate(input: EvaluateInput): Promise<AIRankingResult> {
    const { sessionId, job, candidates } = input;
    const preferences = this.resolvePreferences(input.preferences);

    if (candidates.length === 0) {
      throw new ScreeningError("There are no candidates to screen in this session.");
    }

    const prompt = this.buildPrompt(sessionId, job, candidates);
    const systemPrompt = this.buildSystemPrompt(preferences, candidates.length);
    const timeoutMs =
      this.getPositiveIntEnv("AI_REQUEST_TIMEOUT_MS", DEFAULT_AI_REQUEST_TIMEOUT_MS) +
      TIMEOUT_PER_CANDIDATE_MS * candidates.length;

    return this.generateWithRetry(async (abortSignal) => {
      const response = await genai.models.generateContent({
        model: DEFAULT_MODEL,
        contents: [
          {
            role: "user",
            parts: [{ text: prompt }],
          },
        ],
        config: {
          systemInstruction: {
            parts: [{ text: systemPrompt }],
          },
          responseMimeType: "application/json",
          temperature: 0.1,
          maxOutputTokens: MAX_OUTPUT_TOKENS,
          abortSignal,
        },
      });

      const finishReason = response.candidates?.[0]?.finishReason;
      if (finishReason === FinishReason.MAX_TOKENS) {
        throw new ScreeningError(
          "The AI response was too long for this batch. Try screening fewer candidates at once.",
        );
      }
      if (
        finishReason === FinishReason.SAFETY ||
        finishReason === FinishReason.PROHIBITED_CONTENT ||
        finishReason === FinishReason.BLOCKLIST
      ) {
        throw new ScreeningError(
          "The AI service declined to evaluate this batch. Review the job and candidate content and try again.",
        );
      }

      const raw = response.text;
      if (!raw || !raw.trim()) {
        throw new ScreeningError("The AI service returned an empty response.", true);
      }

      return this.parse(raw);
    }, timeoutMs);
  }

  private resolvePreferences(preferences?: Partial<ScreeningPreferences>): ScreeningPreferences {
    const weights = preferences?.weights;
    const validWeights =
      weights &&
      [weights.skills, weights.experience, weights.education].every(
        (value) => Number.isFinite(value) && value >= 0,
      ) &&
      weights.skills + weights.experience + weights.education > 0;

    return {
      weights: validWeights ? weights : DEFAULT_SCREENING_PREFERENCES.weights,
      defaultShortlistSize:
        preferences?.defaultShortlistSize ?? DEFAULT_SCREENING_PREFERENCES.defaultShortlistSize,
    };
  }

  /** Splits the non-cultural points according to the recruiter's weights (rounded, summing to 100). */
  static computeDimensionPoints(weights: ScreeningPreferences["weights"]) {
    const available = 100 - CULTURAL_FIT_POINTS;
    const total = weights.skills + weights.experience + weights.education;
    const skills = Math.round((weights.skills / total) * available);
    const experience = Math.round((weights.experience / total) * available);
    const education = available - skills - experience;
    return { skills, experience, education, cultural: CULTURAL_FIT_POINTS };
  }

  static shortlistLimit(size: ScreeningPreferences["defaultShortlistSize"]): number | null {
    if (size === "all") return null;
    const parsed = Number(size);
    return Number.isInteger(parsed) && parsed > 0 ? parsed : null;
  }

  private buildSystemPrompt(preferences: ScreeningPreferences, candidateCount: number) {
    const points = AIService.computeDimensionPoints(preferences.weights);
    const limit = AIService.shortlistLimit(preferences.defaultShortlistSize);
    const shortlist =
      limit === null
        ? "- Put every candidate you would recommend for interview in recommended_for_interview."
        : `- Put at most ${Math.min(limit, candidateCount)} candidates (the strongest) in recommended_for_interview; move other viable candidates to hold_pool.`;

    return SYSTEM_PROMPT_TEMPLATE.replace("{{SKILLS}}", String(points.skills))
      .replace("{{EXPERIENCE}}", String(points.experience))
      .replace("{{EDUCATION}}", String(points.education))
      .replace("{{CULTURAL}}", String(points.cultural))
      .replace("{{SHORTLIST}}", shortlist);
  }

  private buildPrompt(
    sessionId: string,
    job: IJob,
    candidates: ICandidate[],
  ): string {
    const jobContext = {
      session_id: sessionId,
      job_title: job.title,
      job_description: job.description,
      required_skills: job.requiredSkills,
      nice_to_have_skills: job.niceToHaveSkills,
      experience_level: job.experienceLevel,
      min_years_experience: job.minYearsExperience,
      max_years_experience: job.maxYearsExperience ?? null,
      employment_type: job.employmentType ?? null,
      education_minimum: job.educationMinimum ?? null,
      location: job.location,
      remote: job.remote,
      hard_requirements: job.hardRequirements,
    };

    const candidatesContext = candidates.map((c) => ({
      candidate_id: c._id.toString(),
      candidate_name: this.buildCandidateName(c),
      headline: c.headline,
      summary: c.bio ?? null,
      location: c.location,
      languages: c.languages,
      total_years_experience: this.getTotalYearsExperience(c),
      work_experience: c.experience,
      education: c.education,
      skills: c.skills,
      certifications: c.certifications,
      extraction_confidence: c.extractionConfidence,
      extraction_warnings: c.extractionWarnings ?? [],
    }));

    return `
    ## JOB REQUIREMENT
    ${JSON.stringify(jobContext, null, 2)}

    ## CANDIDATE BATCH (${candidates.length} candidates)
    ${JSON.stringify(candidatesContext, null, 2)}

    ## INSTRUCTION
    Evaluate all ${candidates.length} candidates against the job requirement.
    Rank them relative to each other. Return the complete JSON object only.
    `.trim();
  }

  private buildCandidateName(candidate: ICandidate): string {
    return [candidate.firstName, candidate.lastName]
      .filter(Boolean)
      .join(" ")
      .trim();
  }

  private getTotalYearsExperience(candidate: ICandidate): number {
    return (candidate.experience ?? []).reduce((total, item) => {
      const startYear = this.getYear(item.startDate);
      if (!startYear) return total;

      const endYear = item.isCurrent
        ? new Date().getFullYear()
        : (this.getYear(item.endDate) ?? new Date().getFullYear());
      const years = Math.max(0, endYear - startYear);
      return total + years;
    }, 0);
  }

  private getYear(value?: string): number | null {
    if (!value) return null;

    const match = value.match(/\b(19|20)\d{2}\b/);
    if (match) return Number(match[0]);

    const parsed = new Date(value);
    const year = parsed.getFullYear();
    return Number.isNaN(year) ? null : year;
  }

  private parse(raw: string): AIRankingResult {
    const cleaned = this.cleanJsonResponse(raw);
    let parsed: unknown;
    try {
      parsed = JSON.parse(cleaned);
    } catch {
      throw new ScreeningError("The AI service returned an unreadable response.", true);
    }

    return this.validateResult(parsed);
  }

  private cleanJsonResponse(raw: string): string {
    return raw
      .trim()
      .replace(/^```json\s*/i, "")
      .replace(/^```\s*/i, "")
      .replace(/```\s*$/i, "")
      .trim();
  }

  private validateResult(result: unknown): AIRankingResult {
    const candidate = result as Partial<AIRankingResult> | null;
    if (!candidate || typeof candidate !== "object" || !Array.isArray(candidate.rankings)) {
      throw new ScreeningError("The AI service returned an incomplete response.", true);
    }

    const summary =
      candidate.batch_summary && typeof candidate.batch_summary === "object"
        ? candidate.batch_summary
        : ({} as Partial<BatchSummary>);

    return {
      session_id: typeof candidate.session_id === "string" ? candidate.session_id : undefined,
      rankings: candidate.rankings,
      batch_summary: summary as BatchSummary,
    };
  }

  /**
   * Runs one model call per attempt with a real timeout (the request is aborted, not just raced)
   * and retries transient provider failures and unreadable model output.
   */
  private async generateWithRetry<T>(
    operation: (abortSignal: AbortSignal) => Promise<T>,
    timeoutMs: number,
  ): Promise<T> {
    const maxRetries = this.getNonNegativeIntEnv("AI_MAX_RETRIES", DEFAULT_AI_MAX_RETRIES);
    const baseDelayMs = this.getPositiveIntEnv(
      "AI_RETRY_BASE_DELAY_MS",
      DEFAULT_AI_RETRY_BASE_DELAY_MS,
    );

    let lastError: unknown;

    for (let attempt = 0; attempt <= maxRetries; attempt += 1) {
      const controller = new AbortController();
      const timer = setTimeout(() => controller.abort(), timeoutMs);

      try {
        return await operation(controller.signal);
      } catch (error) {
        lastError = controller.signal.aborted
          ? new ScreeningError(
              "The AI service took too long to respond. Try again, or screen fewer candidates at once.",
              true,
            )
          : error;

        if (!this.isRetryableError(lastError) || attempt === maxRetries) {
          break;
        }

        await this.delay(baseDelayMs * (attempt + 1));
      } finally {
        clearTimeout(timer);
      }
    }

    throw this.toAIServiceError(lastError);
  }

  private isRetryableError(error: unknown) {
    if (error instanceof ScreeningError) {
      return error.retryable;
    }
    if (error instanceof AppError) {
      return false;
    }

    const status = (error as { status?: unknown })?.status;
    if (typeof status === "number") {
      return status === 429 || status >= 500;
    }

    const message =
      error instanceof Error ? error.message.toLowerCase() : String(error).toLowerCase();

    return (
      message.includes("500") ||
      message.includes("502") ||
      message.includes("503") ||
      message.includes("504") ||
      message.includes("429") ||
      message.includes("internal") ||
      message.includes("unavailable") ||
      message.includes("overloaded") ||
      message.includes("rate limit") ||
      message.includes("resource_exhausted") ||
      message.includes("timed out") ||
      message.includes("timeout") ||
      message.includes("fetch failed") ||
      message.includes("econnreset")
    );
  }

  private toAIServiceError(error: unknown) {
    if (error instanceof AppError) {
      return error;
    }

    // Raw provider errors can contain request details; log them, never store/show them.
    console.error("[AIService] Provider error:", error);
    return new ScreeningError(PROVIDER_ERROR_MESSAGE);
  }

  private getPositiveIntEnv(name: string, fallback: number) {
    const raw = process.env[name]?.trim();
    if (!raw) return fallback;

    const parsed = Number(raw);
    return Number.isInteger(parsed) && parsed > 0 ? parsed : fallback;
  }

  private getNonNegativeIntEnv(name: string, fallback: number) {
    const raw = process.env[name]?.trim();
    if (!raw) return fallback;

    const parsed = Number(raw);
    return Number.isInteger(parsed) && parsed >= 0 ? parsed : fallback;
  }

  private delay(ms: number) {
    return new Promise((resolve) => setTimeout(resolve, ms));
  }
}
