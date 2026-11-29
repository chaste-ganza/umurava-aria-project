import mongoose from 'mongoose';
import { Session } from './sessions.model';
import { Candidate } from '../candidates/candidates.model';
import { ICandidate } from '../candidates/candidates.types';
import { Job } from '../jobs/jobs.model';
import { IJob } from '../jobs/jobs.types';
import { User } from '../auth/auth.model';
import { IAiScreeningPreferences, ScreeningMode } from '../auth/auth.types';
import { CreateSessionDto, FeedbackDto } from './sessions.dto';
import { AppError, toSafeMessage } from '../../middleware/error';
import { parseObjectId } from '../../utils/object-id';
import {
  AIService,
  AIRankingResult,
  DEFAULT_MODEL,
  ScreeningError,
  ScreeningPreferences,
  VERDICTS,
  Verdict,
} from '../../ai/ai.service';
import { NotificationService } from '../notifications/notification.service';

const aiService = new AIService();
const notificationService = new NotificationService();

const SESSION_JOB_FIELDS = 'title experienceLevel location remote status';
// Never expose server file paths (sourceDocument.path / storedName) to the client.
const SESSION_CANDIDATE_FIELDS =
  'firstName lastName email headline location skills bio sourceDocument.originalName sourceDocument.mimeType';

const GENERIC_SCREENING_FAILURE = 'Screening failed. Please try again.';

const SCREENING_MODE_LABELS: Record<ScreeningMode, string> = {
  umurava: 'Umurava profiles only',
  external: 'external applicants only',
  both: 'all candidates',
};

type ScreeningSettings = ScreeningPreferences & { defaultScreeningMode: ScreeningMode };

type NormalizedRankedResult = {
  rank: number;
  candidateId: mongoose.Types.ObjectId;
  aiScore: number;
  finalScore: number;
  verdict: Verdict;
  strengths: string[];
  gaps: string[];
  citations: Array<{ dimension: string; evidence: string; source_section: string; impact: string }>;
  recruiterNote: string;
  hardDisqualificationReason: string | null;
  feedbackStatus: 'pending';
  feedbackReason: null;
};

type NormalizedBatchSummary = {
  recommended_for_interview: string[];
  hold_pool: string[];
  not_advancing: string[];
  top_differentiator: string;
  talent_pool_quality: 'HIGH' | 'MEDIUM' | 'LOW';
};

function toFiniteNumber(value: unknown): number | null {
  const parsed = typeof value === 'string' ? Number(value.trim()) : value;
  return typeof parsed === 'number' && Number.isFinite(parsed) ? parsed : null;
}

function clampScore(value: number) {
  return Math.min(100, Math.max(0, Math.round(value)));
}

function toStringList(value: unknown): string[] {
  if (!Array.isArray(value)) return [];
  return value
    .filter((item): item is string | number => typeof item === 'string' || typeof item === 'number')
    .map((item) => String(item).trim())
    .filter(Boolean);
}

function toNonEmptyString(value: unknown): string | null {
  if (typeof value !== 'string') return null;
  const trimmed = value.trim();
  if (!trimmed || ['null', 'none', 'n/a', 'undefined'].includes(trimmed.toLowerCase())) return null;
  return trimmed;
}

function verdictFromScore(score: number): Verdict {
  if (score >= 80) return 'STRONG_MATCH';
  if (score >= 65) return 'GOOD_MATCH';
  if (score >= 50) return 'BORDERLINE';
  return 'WEAK_MATCH';
}

function normalizeVerdict(value: unknown, score: number, hardReason: string | null): Verdict {
  if (hardReason) return 'DISQUALIFIED';
  if (typeof value === 'string') {
    const normalized = value.trim().toUpperCase().replace(/[\s-]+/g, '_');
    if ((VERDICTS as readonly string[]).includes(normalized)) return normalized as Verdict;
  }
  return verdictFromScore(score);
}

export class SessionsService {
  private populateSessionQuery<T>(query: T) {
    return (query as any)
      .populate('jobId', SESSION_JOB_FIELDS)
      .populate('candidateIds', SESSION_CANDIDATE_FIELDS);
  }

  /** D1: only active jobs can be screened. */
  private assertJobCanBeScreened(job: Pick<IJob, 'status'>) {
    if (job.status === 'draft') {
      throw new AppError(
        'This job is still a draft. Save it from its review page to activate it before screening.',
        409,
      );
    }
    if (job.status === 'closed') {
      throw new AppError('This job is closed, so its candidates can no longer be screened.', 409);
    }
  }

  private async loadScreeningSettings(userId: string): Promise<ScreeningSettings> {
    const user = await User.findById(userId).select('preferences.aiScreening').lean();
    const prefs = (user?.preferences?.aiScreening ?? {}) as Partial<IAiScreeningPreferences>;
    return {
      weights: prefs.weights as ScreeningPreferences['weights'],
      defaultShortlistSize: prefs.defaultShortlistSize ?? '10',
      defaultScreeningMode: prefs.defaultScreeningMode ?? 'both',
    };
  }

  /** D2: the recruiter's screening mode decides which candidate sources are screened. */
  private filterByScreeningMode<T extends Pick<ICandidate, 'source'>>(candidates: T[], mode: ScreeningMode) {
    if (mode === 'umurava') return candidates.filter((c) => c.source === 'umurava_json');
    if (mode === 'external') return candidates.filter((c) => c.source !== 'umurava_json');
    return candidates;
  }

  private screeningModeError(mode: ScreeningMode) {
    return new AppError(
      `None of these candidates match your screening mode (${SCREENING_MODE_LABELS[mode]}). ` +
        'Change the default screening mode in Settings or choose other candidates.',
      400,
    );
  }

  async create(data: CreateSessionDto, createdBy: string) {
    const jobId = parseObjectId(data.jobId, 'Job ID');
    const job = await Job.findOne({ _id: jobId, createdBy });
    if (!job) throw new AppError('Job not found', 404);
    this.assertJobCanBeScreened(job);

    const uniqueCandidateIds = Array.from(new Set(data.candidateIds));
    const candidateIds = uniqueCandidateIds.map((id) => parseObjectId(id, 'Candidate ID'));

    const [candidates, settings] = await Promise.all([
      Candidate.find({ _id: { $in: candidateIds }, uploadedBy: createdBy }).select('_id source'),
      this.loadScreeningSettings(createdBy),
    ]);

    if (candidates.length === 0) {
      throw new AppError('No valid candidates found', 404);
    }

    const eligible = this.filterByScreeningMode(candidates, settings.defaultScreeningMode);
    if (eligible.length === 0) {
      throw this.screeningModeError(settings.defaultScreeningMode);
    }

    const candidatesById = new Map(eligible.map((candidate) => [candidate._id.toString(), candidate]));
    const orderedCandidates = uniqueCandidateIds
      .map((id) => candidatesById.get(id))
      .filter((candidate): candidate is (typeof eligible)[number] => Boolean(candidate));

    const session = await Session.create({
      jobId,
      name: data.name,
      candidateIds: orderedCandidates.map((candidate) => candidate._id),
      modelUsed: DEFAULT_MODEL,
      createdBy,
    });

    return session;
  }

  async run(sessionId: string, createdBy: string) {
    const parsedSessionId = parseObjectId(sessionId, 'Session ID');

    // Validate everything that can fail BEFORE taking the processing lock,
    // so a rejected run never leaves the session stuck in "processing".
    const existing = await Session.findOne({ _id: parsedSessionId, createdBy }).select(
      'status jobId candidateIds',
    );
    if (!existing) throw new AppError('Session not found', 404);
    if (existing.status === 'processing') {
      throw new AppError('This screening is already running', 409);
    }

    const [job, allCandidates, settings] = await Promise.all([
      Job.findOne({ _id: existing.jobId, createdBy }),
      Candidate.find({ _id: { $in: existing.candidateIds }, uploadedBy: createdBy }),
      this.loadScreeningSettings(createdBy),
    ]);

    if (!job) throw new AppError('The job for this screening no longer exists', 404);
    this.assertJobCanBeScreened(job);

    if (allCandidates.length === 0) {
      throw new AppError(
        'None of the candidates in this screening exist anymore. Create a new screening with current candidates.',
        400,
      );
    }

    const candidates = this.filterByScreeningMode(allCandidates, settings.defaultScreeningMode);
    if (candidates.length === 0) {
      throw this.screeningModeError(settings.defaultScreeningMode);
    }

    // D3: re-running replaces previous results (and their feedback) instead of appending.
    const session = await Session.findOneAndUpdate(
      { _id: parsedSessionId, createdBy, status: { $ne: 'processing' } },
      {
        $set: { status: 'processing', rankedResults: [], modelUsed: DEFAULT_MODEL },
        $unset: { error: 1, processingTimeMs: 1, batchSummary: 1 },
      },
      { returnDocument: 'after' },
    );

    if (!session) {
      throw new AppError('This screening is already running', 409);
    }

    try {
      // Drop evaluation history from previous runs of this session so a re-run replaces it.
      await Candidate.updateMany(
        { 'evaluationHistory.sessionId': session._id },
        { $pull: { evaluationHistory: { sessionId: session._id } } },
      );
    } catch (err) {
      await this.markFailed(session.id, err, null);
      throw err;
    }

    this.runInBackground(session.id, job, candidates, createdBy, settings).catch((err) => {
      console.error(`[Sessions] Background screening ${session.id} crashed:`, err);
    });

    return { message: 'Screening started', sessionId: session.id };
  }

  private async markFailed(sessionId: string, err: unknown, processingTimeMs: number | null) {
    const message =
      err instanceof AppError ? toSafeMessage(err, GENERIC_SCREENING_FAILURE) : GENERIC_SCREENING_FAILURE;
    try {
      await Session.updateOne(
        { _id: sessionId, status: 'processing' },
        {
          $set: {
            status: 'failed',
            error: message,
            ...(processingTimeMs !== null && { processingTimeMs }),
          },
        },
      );
    } catch (updateErr) {
      console.error(`[Sessions] Could not mark screening ${sessionId} as failed:`, updateErr);
    }
  }

  private async notifySafely(data: { user: string; type: string; message: string; jobId?: string }) {
    try {
      await notificationService.createNotification(data);
    } catch (err) {
      console.error('[Sessions] Could not create notification:', err);
    }
  }

  private async runInBackground(
    sessionId: string,
    job: IJob,
    candidates: ICandidate[],
    createdBy: string,
    settings: ScreeningSettings,
  ) {
    const start = Date.now();
    let rankedResults: NormalizedRankedResult[];
    let completed: unknown;

    try {
      const result = await aiService.evaluate({ sessionId, job, candidates, preferences: settings });

      rankedResults = this.normalizeRankings(result, candidates);
      const batchSummary = this.normalizeBatchSummary(
        result.batch_summary,
        rankedResults,
        AIService.shortlistLimit(settings.defaultShortlistSize),
      );

      completed = await Session.findOneAndUpdate(
        { _id: sessionId, status: 'processing' },
        {
          $set: {
            status: 'completed',
            rankedResults,
            batchSummary,
            processingTimeMs: Date.now() - start,
          },
        },
        { returnDocument: 'after', runValidators: true },
      );
    } catch (err) {
      console.error(`[Sessions] Screening ${sessionId} failed:`, err);
      await this.markFailed(sessionId, err, Date.now() - start);
      await this.notifySafely({
        user: createdBy,
        // No dedicated failure type exists in the notification model; the message carries the outcome.
        type: 'screening_completed',
        message: `AI Screening for job "${job.title}" failed. Please try again.`,
        jobId: job._id.toString(),
      });
      return;
    }

    // Session was deleted (e.g. with its job) or recovered while the AI was running.
    if (!completed) return;

    try {
      const evaluatedAt = new Date();
      const sessionObjectId = new mongoose.Types.ObjectId(sessionId);
      await Candidate.bulkWrite(
        rankedResults.map((r) => ({
          updateOne: {
            filter: { _id: r.candidateId },
            update: {
              $push: {
                evaluationHistory: {
                  sessionId: sessionObjectId,
                  jobId: job._id,
                  aiScore: r.aiScore,
                  finalScore: r.finalScore,
                  verdict: r.verdict,
                  strengths: r.strengths,
                  gaps: r.gaps,
                  evaluatedAt,
                },
              },
            },
          },
        })),
        { ordered: false },
      );
    } catch (err) {
      console.error(`[Sessions] Could not record evaluation history for ${sessionId}:`, err);
    }

    const skipped = candidates.length - rankedResults.length;
    await this.notifySafely({
      user: createdBy,
      type: 'screening_completed',
      message:
        `AI Screening for job "${job.title}" has completed. Evaluated ${rankedResults.length} candidates.` +
        (skipped > 0 ? ` ${skipped} could not be evaluated.` : ''),
      jobId: job._id.toString(),
    });
  }

  /** Keeps only well-formed rankings for candidates that are actually in this batch. */
  private normalizeRankings(result: AIRankingResult, candidates: ICandidate[]): NormalizedRankedResult[] {
    const allowedIds = new Map(candidates.map((c) => [c._id.toString(), c._id as mongoose.Types.ObjectId]));
    const seen = new Set<string>();
    const normalized: Array<NormalizedRankedResult & { modelRank: number }> = [];

    for (const entry of result.rankings) {
      if (!entry || typeof entry !== 'object') continue;

      const id = String((entry as { candidate_id?: unknown }).candidate_id ?? '').trim();
      const candidateId = allowedIds.get(id);
      if (!candidateId || seen.has(id)) continue;

      let score = toFiniteNumber(entry.total_score);
      if (score === null && entry.score_breakdown && typeof entry.score_breakdown === 'object') {
        const parts = Object.values(entry.score_breakdown)
          .map(toFiniteNumber)
          .filter((value): value is number => value !== null);
        score = parts.length > 0 ? parts.reduce((sum, value) => sum + value, 0) : null;
      }
      if (score === null) continue;

      seen.add(id);
      const aiScore = clampScore(score);
      const hardReason = toNonEmptyString(entry.hard_disqualification_reason);
      const citations = Array.isArray(entry.citations)
        ? entry.citations
            .map((citation) => ({
              dimension: toNonEmptyString(citation?.dimension),
              evidence: toNonEmptyString(citation?.evidence),
              source_section: toNonEmptyString(citation?.source_section),
              impact: toNonEmptyString(citation?.impact),
            }))
            .filter(
              (c): c is { dimension: string; evidence: string; source_section: string; impact: string } =>
                Boolean(c.dimension && c.evidence && c.source_section && c.impact),
            )
        : [];

      normalized.push({
        rank: 0,
        modelRank: toFiniteNumber(entry.rank) ?? Number.MAX_SAFE_INTEGER,
        candidateId,
        aiScore,
        finalScore: aiScore,
        verdict: normalizeVerdict(entry.verdict, aiScore, hardReason),
        strengths: toStringList(entry.strengths),
        gaps: toStringList(entry.gaps),
        citations,
        recruiterNote: toNonEmptyString(entry.recruiter_note) ?? 'No recruiter note was provided.',
        hardDisqualificationReason: hardReason,
        feedbackStatus: 'pending',
        feedbackReason: null,
      });
    }

    if (normalized.length === 0) {
      throw new ScreeningError(
        'The AI service did not return usable results for this batch. Please run the screening again.',
      );
    }

    const missing = candidates.length - normalized.length;
    if (missing > 0) {
      console.warn(`[Sessions] AI returned no usable ranking for ${missing} candidate(s)`);
    }

    // Disqualified candidates always rank below qualified ones; otherwise highest score first.
    normalized.sort((a, b) => {
      const aDisq = a.verdict === 'DISQUALIFIED' ? 1 : 0;
      const bDisq = b.verdict === 'DISQUALIFIED' ? 1 : 0;
      if (aDisq !== bDisq) return aDisq - bDisq;
      if (b.aiScore !== a.aiScore) return b.aiScore - a.aiScore;
      return a.modelRank - b.modelRank;
    });

    return normalized.map(({ modelRank: _modelRank, ...rest }, index) => ({ ...rest, rank: index + 1 }));
  }

  /** Makes the batch summary consistent with the validated rankings and the shortlist size setting. */
  private normalizeBatchSummary(
    summary: Partial<NormalizedBatchSummary> | undefined,
    rankedResults: NormalizedRankedResult[],
    shortlistLimit: number | null,
  ): NormalizedBatchSummary {
    const byId = new Map(rankedResults.map((r) => [r.candidateId.toString(), r]));
    const assigned = new Set<string>();
    const pick = (ids: unknown) =>
      toStringList(ids).filter((id) => {
        if (!byId.has(id) || assigned.has(id)) return false;
        assigned.add(id);
        return true;
      });
    const byRank = (a: string, b: string) => byId.get(a)!.rank - byId.get(b)!.rank;

    let recommended = pick(summary?.recommended_for_interview).sort(byRank);
    const hold = pick(summary?.hold_pool);
    const notAdvancing = pick(summary?.not_advancing);

    // Disqualified candidates are never recommended.
    const disqualified = recommended.filter((id) => byId.get(id)!.verdict === 'DISQUALIFIED');
    recommended = recommended.filter((id) => byId.get(id)!.verdict !== 'DISQUALIFIED');
    notAdvancing.push(...disqualified);

    if (shortlistLimit !== null && recommended.length > shortlistLimit) {
      hold.unshift(...recommended.slice(shortlistLimit));
      recommended = recommended.slice(0, shortlistLimit);
    }

    for (const result of rankedResults) {
      const id = result.candidateId.toString();
      if (assigned.has(id)) continue;
      if (result.verdict === 'WEAK_MATCH' || result.verdict === 'DISQUALIFIED') notAdvancing.push(id);
      else hold.push(id);
    }

    const quality =
      typeof summary?.talent_pool_quality === 'string'
        ? summary.talent_pool_quality.trim().toUpperCase()
        : '';
    const topScore = rankedResults[0]?.aiScore ?? 0;

    return {
      recommended_for_interview: recommended,
      hold_pool: hold.sort(byRank),
      not_advancing: notAdvancing.sort(byRank),
      top_differentiator:
        toNonEmptyString(summary?.top_differentiator) ?? 'No differentiator summary was provided.',
      talent_pool_quality:
        quality === 'HIGH' || quality === 'MEDIUM' || quality === 'LOW'
          ? quality
          : topScore >= 80
            ? 'HIGH'
            : topScore >= 65
              ? 'MEDIUM'
              : 'LOW',
    };
  }

  async findAll(createdBy: string) {
    // List view: citations are only needed on the session detail page.
    const sessions = await this.populateSessionQuery(
      Session.find({ createdBy }).select('-rankedResults.citations'),
    ).sort({ createdAt: -1 });
    return sessions;
  }

  async findOne(sessionId: string, createdBy: string) {
    const parsedSessionId = parseObjectId(sessionId, 'Session ID');
    const session = await this.populateSessionQuery(
      Session.findOne({ _id: parsedSessionId, createdBy }),
    );
    if (!session) throw new AppError('Session not found', 404);
    return session;
  }

  async submitFeedback(sessionId: string, data: FeedbackDto, createdBy: string) {
    const parsedSessionId = parseObjectId(sessionId, 'Session ID');
    const candidateId = parseObjectId(data.candidateId, 'Candidate ID');
    const session = await Session.findOne({ _id: parsedSessionId, createdBy });
    if (!session) throw new AppError('Session not found', 404);
    if (session.status !== 'completed') {
      throw new AppError('This screening has not completed yet', 400);
    }

    const existingResult = session.rankedResults.find(
      (r) => r.candidateId.toString() === candidateId.toString(),
    );
    if (!existingResult) throw new AppError('Candidate not found in this session', 404);
    if (existingResult.feedbackStatus !== 'pending') {
      throw new AppError('Feedback has already been submitted for this candidate', 409);
    }

    const nextFinalScore =
      data.action === 'overridden' && data.adjustedScore !== undefined
        ? clampScore(data.adjustedScore)
        : existingResult.finalScore;
    const reason = data.reason?.trim() ? data.reason.trim() : null;

    const updatedSession = await Session.findOneAndUpdate(
      {
        _id: parsedSessionId,
        createdBy,
        status: 'completed',
        rankedResults: {
          $elemMatch: {
            candidateId,
            feedbackStatus: 'pending',
          },
        },
      },
      {
        $set: {
          'rankedResults.$.feedbackStatus': data.action,
          'rankedResults.$.finalScore': nextFinalScore,
          'rankedResults.$.feedbackReason': reason,
        },
      },
      { returnDocument: 'after', runValidators: true },
    );

    if (!updatedSession) {
      throw new AppError('Feedback has already been submitted for this candidate', 409);
    }

    // History holds exactly one entry per session (re-runs replace it), so the positional
    // operator always targets this session's entry.
    try {
      await Candidate.updateOne(
        { _id: candidateId, 'evaluationHistory.sessionId': parsedSessionId },
        { $set: { 'evaluationHistory.$.finalScore': nextFinalScore } },
      );
    } catch (err) {
      console.error(`[Sessions] Could not update evaluation history for ${candidateId}:`, err);
    }

    return this.findOne(sessionId, createdBy);
  }
}
