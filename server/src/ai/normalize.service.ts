import { PDFParse } from "pdf-parse";
import Papa from "papaparse";
import ExcelJS from "exceljs";
import { GoogleGenAI } from "@google/genai";
import { z } from "zod";
import {
  ingestCandidateDto,
  IngestCandidateDto,
} from "../features/candidates/candidates.dto";
import { AppError } from "../middleware/error";

const genai = new GoogleGenAI({ apiKey: process.env.GEMINI_API_KEY! });
const DEFAULT_MODEL = "gemini-2.5-flash-lite";
const DEFAULT_AI_REQUEST_TIMEOUT_MS = 45000;
const DEFAULT_AI_MAX_RETRIES = 2;
const DEFAULT_AI_RETRY_BASE_DELAY_MS = 1500;
// Keeps very long PDFs (or PDFs full of junk text) within a sensible prompt size.
const MAX_RESUME_TEXT_CHARS = 60000;
const MIN_RESUME_TEXT_CHARS = 20;

const NAME_HEADERS = ["fullname", "full_name", "name", "candidate_name"];
const FIRST_NAME_HEADERS = ["first_name", "firstname", "given_name"];
const LAST_NAME_HEADERS = ["last_name", "lastname", "surname", "family_name"];
const EMAIL_HEADERS = ["email", "email_address", "e_mail", "mail"];

const SOCIAL_LINK_KEY_PATTERN = /^[a-z][a-z0-9_-]{0,39}$/;

export type ParsingFieldKey =
  | "name"
  | "email"
  | "skills"
  | "experience"
  | "education"
  | "location"
  | "certifications";

export type ParsingPreferences = {
  fields: Record<ParsingFieldKey, boolean>;
  fallbackBehavior: "blank" | "flag";
};

/** Same defaults as the User preferences schema: every field on, missing data flagged. */
export const DEFAULT_PARSING_PREFERENCES: ParsingPreferences = {
  fields: {
    name: true,
    email: true,
    skills: true,
    experience: true,
    education: true,
    location: true,
    certifications: true,
  },
  fallbackBehavior: "flag",
};

export type NormalizedCandidate = {
  data: IngestCandidateDto;
  warnings: string[];
};

export type SpreadsheetRow = {
  /** 1-based row number as the user sees it in the file (header is row 1). */
  rowNumber: number;
  values: Record<string, string>;
};

type Loose = Record<string, unknown>;

export class NormalizeService {
  async fromPDF(
    buffer: Buffer,
    preferences: ParsingPreferences = DEFAULT_PARSING_PREFERENCES,
  ): Promise<NormalizedCandidate> {
    const text = await this.extractPdfText(buffer);
    const parsed = await this.generateResumeJson(text);
    return this.normalizeCandidate(this.sanitizeAiCandidate(parsed), preferences);
  }

  /**
   * Reads a .csv or .xlsx file into rows. Whole-file problems (unreadable, empty, no email column)
   * are reported as 400s; problems in individual rows are left to `fromSpreadsheetRow`.
   */
  async parseSpreadsheet(buffer: Buffer, extension: string): Promise<SpreadsheetRow[]> {
    const rows = extension === ".xlsx"
      ? await this.parseXlsxRows(buffer)
      : this.parseCsvRows(buffer);

    if (rows.length === 0) {
      throw new AppError("The file does not contain any candidate rows.", 400);
    }

    return rows;
  }

  /** Builds a validated candidate from one spreadsheet row. Throws a 422 AppError with a short reason. */
  fromSpreadsheetRow(
    row: SpreadsheetRow,
    preferences: ParsingPreferences = DEFAULT_PARSING_PREFERENCES,
  ): NormalizedCandidate {
    return this.normalizeCandidate(this.mapSpreadsheetRow(row.values), preferences);
  }

  // ---------------------------------------------------------------------------
  // PDF + AI
  // ---------------------------------------------------------------------------

  private async extractPdfText(buffer: Buffer): Promise<string> {
    const parser = new PDFParse({ data: buffer });
    let text: string;

    try {
      const parsed = await parser.getText();
      text = parsed.text ?? "";
    } catch (error) {
      console.error("[Resume parsing] PDF text extraction failed:", error);
      throw new AppError(
        "This PDF could not be read. It may be corrupted or password-protected.",
        422,
      );
    } finally {
      await parser.destroy().catch(() => undefined);
    }

    // pdf-parse adds "-- 1 of 2 --" page markers; ignore them when checking for real content.
    const meaningful = text.replace(/--\s*\d+\s+of\s+\d+\s*--/g, "").trim();
    if (meaningful.length < MIN_RESUME_TEXT_CHARS) {
      throw new AppError(
        "No readable text was found in this PDF. Scanned or image-only resumes are not supported.",
        422,
      );
    }

    return meaningful.slice(0, MAX_RESUME_TEXT_CHARS);
  }

  private buildResumePrompt(text: string) {
    return `Parse this resume and return a JSON object with the following structure:
{
  "firstName": "string",
  "lastName": "string",
  "email": "string",
  "headline": "string",
  "bio": "string (optional)",
  "location": "string",
  "skills": [{"name": "string", "level": "Beginner|Intermediate|Advanced|Expert", "yearsOfExperience": number}],
  "languages": [{"name": "string", "proficiency": "Basic|Conversational|Fluent|Native"}],
  "experience": [{"company": "string", "role": "string", "startDate": "string", "endDate": "string (optional)", "description": "string", "technologies": ["string"], "isCurrent": boolean}],
  "education": [{"institution": "string", "degree": "string", "fieldOfStudy": "string", "startYear": number, "endYear": number (optional)}],
  "certifications": [{"name": "string", "issuer": "string", "issueDate": "string"}],
  "projects": [{"name": "string", "description": "string", "technologies": ["string"], "role": "string", "link": "url (optional)", "startDate": "string", "endDate": "string (optional)"}],
  "availability": {"status": "Available|Open to Opportunities|Not Available", "type": "Full-time|Part-time|Contract", "startDate": "string (optional)"},
  "socialLinks": {"linkedin": "url (optional)", "github": "url (optional)", "portfolio": "url (optional)"}
}

Extract all information from the provided resume text and return it as a valid JSON object matching this structure. Only return JSON, no markdown, no code fences, no extra text. If a field cannot be found, omit it or use appropriate defaults. Never invent or infer data that is not explicitly present.

Resume text:\n\n${text}`;
  }

  /** Calls Gemini with a real (aborting) timeout and retries transient failures, including bad JSON. */
  private async generateResumeJson(text: string): Promise<unknown> {
    const maxRetries = this.getPositiveIntEnv("AI_MAX_RETRIES", DEFAULT_AI_MAX_RETRIES);
    const baseDelayMs = this.getPositiveIntEnv("AI_RETRY_BASE_DELAY_MS", DEFAULT_AI_RETRY_BASE_DELAY_MS);
    const timeoutMs = this.getPositiveIntEnv("AI_REQUEST_TIMEOUT_MS", DEFAULT_AI_REQUEST_TIMEOUT_MS);
    const prompt = this.buildResumePrompt(text);

    let lastError: unknown;

    for (let attempt = 0; attempt <= maxRetries; attempt += 1) {
      const controller = new AbortController();
      const timer = setTimeout(() => controller.abort(), timeoutMs);

      try {
        const response = await genai.models.generateContent({
          model: DEFAULT_MODEL,
          contents: [{ role: "user", parts: [{ text: prompt }] }],
          config: {
            systemInstruction: {
              parts: [
                {
                  text: `You are a resume parser. Extract all information from the provided resume text and return it as a valid JSON object matching the specified structure. Only return JSON, no markdown, no code fences, no extra text. If a field cannot be found, omit it. Never invent or infer data that is not explicitly present.`,
                },
              ],
            },
            responseMimeType: "application/json",
            temperature: 0,
            abortSignal: controller.signal,
          },
        });

        return this.parseJsonResponse(response.text);
      } catch (error) {
        lastError = controller.signal.aborted
          ? new AppError(`Resume parsing timed out after ${timeoutMs}ms`, 504)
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

  private parseJsonResponse(raw: string | undefined): unknown {
    const cleaned = this.cleanJsonResponse(raw);
    const invalid = new AppError("Resume parsing failed because the AI response was empty or invalid JSON", 502);
    if (!cleaned) throw invalid;

    try {
      const parsed = JSON.parse(cleaned) as unknown;
      if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) throw invalid;
      return parsed;
    } catch {
      throw invalid;
    }
  }

  private cleanJsonResponse(raw?: string): string {
    const trimmed = raw
      ?.replace(/^```json\s*/i, "")
      .replace(/^```\s*/i, "")
      .replace(/```\s*$/i, "")
      .trim() ?? "";

    const start = trimmed.indexOf("{");
    const end = trimmed.lastIndexOf("}");
    return start >= 0 && end > start ? trimmed.slice(start, end + 1) : trimmed;
  }

  private getErrorStatus(error: unknown): number | undefined {
    if (error instanceof AppError) return error.statusCode;
    const status = (error as { status?: unknown } | null)?.status;
    return typeof status === "number" ? status : undefined;
  }

  private isRetryableError(error: unknown) {
    const status = this.getErrorStatus(error);
    if (status !== undefined) {
      return status === 429 || status >= 500;
    }

    const message =
      error instanceof Error ? error.message.toLowerCase() : String(error).toLowerCase();

    return (
      message.includes("503") ||
      message.includes("500") ||
      message.includes("429") ||
      message.includes("unavailable") ||
      message.includes("internal") ||
      message.includes("rate limit") ||
      message.includes("timed out") ||
      message.includes("timeout") ||
      message.includes("fetch failed") ||
      message.includes("econnreset") ||
      message.includes("socket hang up")
    );
  }

  /** Errors returned from here are safe to show: AI provider details only go to the server log. */
  private toAIServiceError(error: unknown) {
    console.error("[Resume parsing] AI request failed:", error);

    const status = this.getErrorStatus(error);
    if (status === 429) {
      return new AppError("The AI service is busy right now. Please try again in a minute.", 429);
    }
    if (status === 504) {
      return new AppError("Reading this resume took too long. Please try again.", 504);
    }
    return new AppError("Could not read this resume right now. Please try again.", 502);
  }

  // ---------------------------------------------------------------------------
  // CSV / XLSX
  // ---------------------------------------------------------------------------

  private decodeText(buffer: Buffer): string {
    let text = buffer.toString("utf-8");

    // Excel on Windows often exports "CSV" as Windows-1252; UTF-8 decoding then yields U+FFFD.
    if (text.includes("�")) {
      try {
        text = new TextDecoder("windows-1252").decode(buffer);
      } catch {
        // Keep the UTF-8 text if the runtime has no windows-1252 decoder.
      }
    }

    return text.replace(/^﻿/, "");
  }

  private parseCsvRows(buffer: Buffer): SpreadsheetRow[] {
    const text = this.decodeText(buffer);
    if (!text.trim()) {
      throw new AppError("The file is empty.", 400);
    }

    const result = Papa.parse<Record<string, unknown>>(text, {
      header: true,
      skipEmptyLines: "greedy",
      transformHeader: (header) => this.normalizeHeader(header),
    });

    // A single-column file has no detectable delimiter, and ragged rows report field-count
    // mismatches: neither should reject the whole file. Rows are validated one by one later.
    const headers = (result.meta.fields ?? []).filter(Boolean);
    if (headers.length === 0) {
      throw new AppError("The CSV file could not be read. Make sure the first row contains column names.", 400);
    }
    this.assertHasEmailColumn(headers);

    return result.data.map((record, index) => ({
      rowNumber: index + 2,
      values: this.toStringRecord(record),
    }));
  }

  private async parseXlsxRows(buffer: Buffer): Promise<SpreadsheetRow[]> {
    const workbook = new ExcelJS.Workbook();

    const arrayBuffer = buffer.buffer.slice(
      buffer.byteOffset,
      buffer.byteOffset + buffer.byteLength,
    ) as ArrayBuffer;

    try {
      await workbook.xlsx.load(arrayBuffer);
    } catch {
      throw new AppError(
        "This spreadsheet could not be read. Make sure it is a valid .xlsx file.",
        400,
      );
    }

    const worksheet = workbook.worksheets.find((sheet) => sheet.actualRowCount > 0);
    if (!worksheet) {
      throw new AppError("The spreadsheet is empty.", 400);
    }

    const headers = new Map<number, string>();
    const rows: SpreadsheetRow[] = [];
    let headerRowNumber: number | undefined;

    worksheet.eachRow((row, rowNumber) => {
      if (headerRowNumber === undefined) {
        headerRowNumber = rowNumber;
        // Index by the real column number: eachCell skips empty cells, so a push()-built
        // header list would shift every column after a blank one.
        row.eachCell((cell, colNumber) => {
          const header = this.normalizeHeader(this.cellToString(cell.value));
          if (header) headers.set(colNumber, header);
        });
        return;
      }

      const values: Record<string, string> = {};
      row.eachCell((cell, colNumber) => {
        const header = headers.get(colNumber);
        if (!header) return;
        const value = this.cellToString(cell.value).trim();
        if (value) values[header] = value;
      });

      if (Object.keys(values).length > 0) {
        rows.push({ rowNumber, values });
      }
    });

    this.assertHasEmailColumn(Array.from(headers.values()));
    return rows;
  }

  private assertHasEmailColumn(headers: string[]) {
    if (!headers.some((header) => EMAIL_HEADERS.includes(header))) {
      throw new AppError('The file must include an "email" column.', 400);
    }
  }

  /** Converts any ExcelJS cell value (rich text, hyperlink, formula, date, error, ...) to text. */
  private cellToString(value: unknown): string {
    if (value === null || value === undefined) return "";
    if (typeof value === "string") return value;
    if (typeof value === "number" || typeof value === "boolean") return String(value);
    if (value instanceof Date) {
      return Number.isNaN(value.getTime()) ? "" : value.toISOString().slice(0, 10);
    }

    if (typeof value === "object") {
      const cell = value as Loose;

      if (Array.isArray(cell.richText)) {
        return cell.richText
          .map((part) => (part && typeof (part as Loose).text === "string" ? (part as Loose).text : ""))
          .join("");
      }

      if ("formula" in cell || "sharedFormula" in cell) {
        return this.cellToString(cell.result);
      }

      if ("hyperlink" in cell) {
        const text = this.cellToString(cell.text);
        if (text) return text;
        return typeof cell.hyperlink === "string" ? cell.hyperlink.replace(/^mailto:/i, "") : "";
      }

      if ("text" in cell) {
        return this.cellToString(cell.text);
      }

      // { error: '#N/A' } and anything unknown.
      return "";
    }

    return "";
  }

  private normalizeHeader(header: string): string {
    return String(header ?? "")
      .replace(/^﻿/, "")
      .trim()
      .toLowerCase()
      .replace(/[\s\-./]+/g, "_")
      .replace(/[^a-z0-9_]/g, "")
      .replace(/_+/g, "_")
      .replace(/^_|_$/g, "");
  }

  private toStringRecord(record: Record<string, unknown>): Record<string, string> {
    const values: Record<string, string> = {};
    for (const [key, value] of Object.entries(record ?? {})) {
      if (!key || key === "__parsed_extra") continue;
      const text = typeof value === "string" ? value.trim() : typeof value === "number" ? String(value) : "";
      if (text) values[key] = text;
    }
    return values;
  }

  private pick(row: Record<string, string>, keys: string[]): string | undefined {
    for (const key of keys) {
      const value = row[key]?.trim();
      if (value) return value;
    }
    return undefined;
  }

  private mapSpreadsheetRow(row: Record<string, string>): Loose {
    const fullName = this.pick(row, NAME_HEADERS);
    const nameParts = this.extractNameParts(fullName ?? "");
    const firstName = this.pick(row, FIRST_NAME_HEADERS) ?? nameParts.firstName;
    const lastName = this.pick(row, LAST_NAME_HEADERS) ?? nameParts.lastName;

    const headline = row.headline ?? row.role ?? row.job_title;

    const skills = this.splitList(row.skills).map((skill) => ({
      name: skill,
      level: "Intermediate",
      yearsOfExperience: this.parseNumber(row.years_of_experience) ?? 0,
    }));

    const languages = this.splitList(row.languages).map((language) => ({
      name: language,
      proficiency: "Fluent",
    }));

    return {
      firstName,
      lastName,
      email: this.pick(row, EMAIL_HEADERS),
      headline,
      bio: row.summary ?? row.bio,
      location: row.location ?? row.city ?? row.country,
      skills,
      languages,
      experience: this.buildExperience(row),
      education: this.buildEducation(row),
      certifications: this.buildCertifications(row),
      projects: this.buildProjects(row),
      availability: {
        status: "Available",
        type: "Full-time",
        startDate: row.available_from,
      },
      socialLinks: {
        linkedin: row.linkedin,
        github: row.github,
        portfolio: row.portfolio,
      },
    };
  }

  private extractNameParts(fullName: string) {
    const parts = fullName.trim().split(/\s+/).filter(Boolean);
    return {
      firstName: parts[0] as string | undefined,
      lastName: parts.slice(1).join(" ") || undefined,
    };
  }

  private splitList(value?: string): string[] {
    if (!value) return [];
    return value
      .split(/[,\n;|]/)
      .map((item) => item.trim())
      .filter(Boolean);
  }

  private parseNumber(value?: string): number | undefined {
    if (!value) return undefined;
    const match = value.match(/-?\d+(\.\d+)?/);
    return match ? Number(match[0]) : undefined;
  }

  private buildExperience(row: Record<string, string>) {
    const company = row.company ?? row.current_company;
    const role = row.role ?? row.job_title;
    const description =
      row.experience_description ?? row.work_experience ?? row.summary;

    if (!company && !role && !description) return [];

    return [
      {
        company: company ?? "Unknown Company",
        role: role ?? row.headline ?? "Unknown Role",
        startDate: row.start_date ?? row.experience_start_date ?? "Unknown",
        endDate: row.end_date ?? row.experience_end_date ?? undefined,
        description: description ?? "Imported from candidate ingestion",
        technologies: this.splitList(row.skills),
        isCurrent: ["true", "yes", "1", "current"].includes(
          (row.is_current ?? "").toLowerCase(),
        ),
      },
    ];
  }

  private buildEducation(row: Record<string, string>) {
    const institution = row.institution ?? row.school ?? row.university;
    const degree = row.degree;
    const fieldOfStudy = row.field_of_study ?? row.major;

    if (!institution && !degree && !fieldOfStudy) return [];

    return [
      {
        institution: institution ?? "Unknown Institution",
        degree: degree ?? "Unknown Degree",
        fieldOfStudy: fieldOfStudy ?? "General Studies",
        startYear: row.start_year,
        endYear: row.end_year,
      },
    ];
  }

  private buildProjects(row: Record<string, string>) {
    const projectName = row.project_name ?? row.project;
    const projectDescription = row.project_description ?? row.summary;

    if (!projectName && !projectDescription) return [];

    return [
      {
        name: projectName ?? "Imported Project",
        description: projectDescription ?? "Imported from candidate ingestion",
        technologies: this.splitList(row.skills),
        role: row.role ?? "Contributor",
        link: row.portfolio ?? row.project_link,
        startDate: row.project_start_date ?? row.start_date ?? "Unknown",
        endDate: row.project_end_date ?? row.end_date ?? undefined,
      },
    ];
  }

  private buildCertifications(row: Record<string, string>) {
    return this.splitList(row.certifications ?? row.certification).map(
      (name) => ({
        name,
        issuer: row.certification_issuer ?? "Unknown Issuer",
        issueDate: row.certification_issue_date ?? "Unknown",
      }),
    );
  }

  // ---------------------------------------------------------------------------
  // Normalization shared by resumes and spreadsheet rows
  // ---------------------------------------------------------------------------

  /** Removes nulls (Gemini's usual "not found" value) so optional fields validate as "missing". */
  private stripNulls(value: unknown): unknown {
    if (value === null || value === undefined) return undefined;
    if (Array.isArray(value)) {
      return value.map((item) => this.stripNulls(item)).filter((item) => item !== undefined);
    }
    if (typeof value === "object") {
      const result: Loose = {};
      for (const [key, item] of Object.entries(value as Loose)) {
        const cleaned = this.stripNulls(item);
        if (cleaned !== undefined) result[key] = cleaned;
      }
      return result;
    }
    return value;
  }

  private sanitizeAiCandidate(raw: unknown): Loose {
    const cleaned = this.stripNulls(raw);
    return cleaned && typeof cleaned === "object" && !Array.isArray(cleaned) ? (cleaned as Loose) : {};
  }

  private normalizeCandidate(candidate: Loose, preferences: ParsingPreferences): NormalizedCandidate {
    const fields = { ...DEFAULT_PARSING_PREFERENCES.fields, ...(preferences?.fields ?? {}) };
    const flag = (preferences?.fallbackBehavior ?? DEFAULT_PARSING_PREFERENCES.fallbackBehavior) === "flag";
    const warnings: string[] = [];
    const note = (message: string) => {
      if (flag) warnings.push(message);
    };

    // Name
    let firstName = this.asString(candidate.firstName);
    let lastName = this.asString(candidate.lastName);
    if (!fields.name) {
      firstName = undefined;
      lastName = undefined;
      note("Name extraction is turned off in parsing settings");
    } else if (!firstName && !lastName) {
      note("Name not found");
    }

    // Email always identifies the candidate (duplicate detection), so it is always extracted.
    const email = (this.asString(candidate.email) ?? "").toLowerCase();

    const headline = this.asString(candidate.headline);
    if (!headline) note("Headline not found");

    let location = this.asString(candidate.location);
    if (!fields.location) {
      location = undefined;
      note("Location extraction is turned off in parsing settings");
    } else if (!location) {
      note("Location not found");
    }

    let skills = this.normalizeSkills(candidate.skills);
    if (!fields.skills) {
      skills = [];
      note("Skills extraction is turned off in parsing settings");
    } else if (skills.length === 0) {
      note("No skills found");
    }

    let experience = this.normalizeExperience(candidate.experience);
    if (!fields.experience) {
      experience = [];
      note("Experience extraction is turned off in parsing settings");
    } else if (experience.length === 0) {
      note("No work experience found");
    }

    let education = this.normalizeEducation(candidate.education, note);
    if (!fields.education) {
      education = [];
      note("Education extraction is turned off in parsing settings");
    } else if (education.length === 0) {
      note("No education found");
    }

    let certifications = this.normalizeCertifications(candidate.certifications);
    if (!fields.certifications) {
      certifications = [];
      note("Certification extraction is turned off in parsing settings");
    }

    const normalized = {
      firstName: firstName ?? "Unknown",
      lastName: lastName ?? "Candidate",
      email,
      headline: headline ?? "Candidate",
      bio: this.asString(candidate.bio),
      location: location ?? "Unknown",
      skills,
      languages: this.normalizeLanguages(candidate.languages),
      experience,
      education,
      certifications,
      projects: this.normalizeProjects(candidate.projects),
      availability: this.normalizeAvailability(candidate.availability),
      socialLinks: this.normalizeSocialLinks(candidate.socialLinks),
    };

    const result = ingestCandidateDto.safeParse(normalized);
    if (!result.success) {
      throw new AppError(this.describeValidationError(result.error), 422);
    }

    return { data: result.data, warnings };
  }

  private describeValidationError(error: z.ZodError): string {
    const issue = error.issues[0];
    if (!issue) return "Some candidate details are invalid";
    if (issue.path[0] === "email") return "No valid email address found";

    const field = issue.path
      .filter((segment): segment is string => typeof segment === "string")
      .join(" ");
    return field ? `Invalid value for ${field}` : "Some candidate details are invalid";
  }

  private asString(value: unknown): string | undefined {
    if (typeof value === "string") {
      const trimmed = value.trim();
      return trimmed.length > 0 ? trimmed : undefined;
    }
    if (typeof value === "number" && Number.isFinite(value)) return String(value);
    return undefined;
  }

  private asNumber(value: unknown): number | undefined {
    if (typeof value === "number") return Number.isFinite(value) ? value : undefined;
    if (typeof value === "string") {
      const match = value.match(/-?\d+(\.\d+)?/);
      return match ? Number(match[0]) : undefined;
    }
    return undefined;
  }

  private asYear(value: unknown): number | undefined {
    if (typeof value === "number" && Number.isInteger(value) && value >= 1900 && value <= 2100) {
      return value;
    }
    if (typeof value === "string" || typeof value === "number") {
      const match = String(value).match(/\b(19|20)\d{2}\b/);
      return match ? Number(match[0]) : undefined;
    }
    return undefined;
  }

  private asBoolean(value: unknown): boolean | undefined {
    if (typeof value === "boolean") return value;
    if (typeof value === "string") {
      const normalized = value.trim().toLowerCase();
      if (["true", "yes", "1", "current", "present"].includes(normalized)) return true;
      if (["false", "no", "0"].includes(normalized)) return false;
    }
    return undefined;
  }

  private asArray(value: unknown): unknown[] {
    return Array.isArray(value) ? value : [];
  }

  private asStringArray(value: unknown): string[] {
    if (typeof value === "string") return this.splitList(value);
    return this.asArray(value)
      .map((item) => this.asString(item))
      .filter((item): item is string => Boolean(item));
  }

  private asObject(value: unknown): Loose {
    return value && typeof value === "object" && !Array.isArray(value) ? (value as Loose) : {};
  }

  private matchEnum<T extends string>(value: unknown, table: Array<[RegExp, T]>, fallback: T): T {
    const text = this.asString(value)?.toLowerCase();
    if (!text) return fallback;
    for (const [pattern, result] of table) {
      if (pattern.test(text)) return result;
    }
    return fallback;
  }

  private normalizeSkills(value: unknown) {
    return this.asArray(value)
      .map((item) => {
        const skill = typeof item === "string" ? { name: item } : this.asObject(item);
        const name = this.asString(skill.name);
        if (!name) return undefined;

        const years = this.asNumber(skill.yearsOfExperience);
        return {
          name,
          level: this.matchEnum<"Beginner" | "Intermediate" | "Advanced" | "Expert">(
            skill.level,
            [
              [/expert|master|guru/, "Expert"],
              [/advanced|proficient|senior|strong/, "Advanced"],
              [/beginner|basic|novice|elementary|junior|familiar/, "Beginner"],
              [/intermediate|working|moderate|good/, "Intermediate"],
            ],
            "Intermediate",
          ),
          yearsOfExperience: years !== undefined && years >= 0 ? years : 0,
        };
      })
      .filter((skill): skill is NonNullable<typeof skill> => Boolean(skill));
  }

  private normalizeLanguages(value: unknown) {
    return this.asArray(value)
      .map((item) => {
        const language = typeof item === "string" ? { name: item } : this.asObject(item);
        const name = this.asString(language.name);
        if (!name) return undefined;

        return {
          name,
          proficiency: this.matchEnum<"Basic" | "Conversational" | "Fluent" | "Native">(
            language.proficiency,
            [
              [/native|mother|bilingual/, "Native"],
              [/fluent|proficient|advanced|full|c1|c2/, "Fluent"],
              [/conversational|intermediate|working|b1|b2/, "Conversational"],
              [/basic|beginner|elementary|limited|a1|a2/, "Basic"],
            ],
            "Conversational",
          ),
        };
      })
      .filter((language): language is NonNullable<typeof language> => Boolean(language));
  }

  private normalizeExperience(value: unknown) {
    return this.asArray(value)
      .map((item) => {
        const entry = this.asObject(item);
        const company = this.asString(entry.company);
        const role = this.asString(entry.role);
        const description = this.asString(entry.description);
        if (!company && !role && !description) return undefined;

        const endDate = this.asString(entry.endDate);
        return {
          company: company ?? "Unknown Company",
          role: role ?? "Unknown Role",
          startDate: this.asString(entry.startDate) ?? "Unknown",
          endDate,
          description: description ?? "Imported from resume",
          technologies: this.asStringArray(entry.technologies),
          isCurrent:
            this.asBoolean(entry.isCurrent) ?? /present|current|now/i.test(endDate ?? ""),
        };
      })
      .filter((entry): entry is NonNullable<typeof entry> => Boolean(entry));
  }

  private normalizeEducation(value: unknown, note: (message: string) => void) {
    return this.asArray(value)
      .map((item) => {
        const entry = this.asObject(item);
        const institution = this.asString(entry.institution);
        const degree = this.asString(entry.degree);
        const fieldOfStudy = this.asString(entry.fieldOfStudy);
        if (!institution && !degree && !fieldOfStudy) return undefined;

        const endYear = this.asYear(entry.endYear);
        let startYear = this.asYear(entry.startYear);
        if (startYear === undefined) {
          startYear = endYear ?? new Date().getFullYear();
          note(`Education start year not found${institution ? ` for ${institution}` : ""}`);
        }

        return {
          institution: institution ?? "Unknown Institution",
          degree: degree ?? "Unknown Degree",
          fieldOfStudy: fieldOfStudy ?? "General Studies",
          startYear,
          endYear,
        };
      })
      .filter((entry): entry is NonNullable<typeof entry> => Boolean(entry));
  }

  private normalizeCertifications(value: unknown) {
    return this.asArray(value)
      .map((item) => {
        const entry = typeof item === "string" ? { name: item } : this.asObject(item);
        const name = this.asString(entry.name);
        if (!name) return undefined;

        return {
          name,
          issuer: this.asString(entry.issuer) ?? "Unknown Issuer",
          issueDate: this.asString(entry.issueDate) ?? "Unknown",
        };
      })
      .filter((entry): entry is NonNullable<typeof entry> => Boolean(entry));
  }

  private normalizeProjects(value: unknown) {
    return this.asArray(value)
      .map((item) => {
        const project = typeof item === "string" ? { name: item } : this.asObject(item);
        const name = this.asString(project.name);
        const description = this.asString(project.description);
        if (!name && !description) return undefined;

        return {
          name: name ?? "Imported Project",
          description: description ?? "Imported from resume",
          technologies: this.asStringArray(project.technologies),
          role: this.asString(project.role) ?? "Contributor",
          link: this.normalizeUrl(project.link),
          startDate: this.asString(project.startDate) ?? "Unknown",
          endDate: this.asString(project.endDate),
        };
      })
      .filter((project): project is NonNullable<typeof project> => Boolean(project));
  }

  private normalizeAvailability(value: unknown) {
    const availability = this.asObject(value);
    return {
      status: this.matchEnum<"Available" | "Open to Opportunities" | "Not Available">(
        availability.status,
        [
          [/not|unavailable/, "Not Available"],
          [/open/, "Open to Opportunities"],
          [/available/, "Available"],
        ],
        "Available",
      ),
      type: this.matchEnum<"Full-time" | "Part-time" | "Contract">(
        availability.type,
        [
          [/part/, "Part-time"],
          [/contract|freelance|temporary/, "Contract"],
          [/full/, "Full-time"],
        ],
        "Full-time",
      ),
      startDate: this.asString(availability.startDate),
    };
  }

  private normalizeSocialLinks(value: unknown): Record<string, string> | undefined {
    const links: Record<string, string> = {};

    for (const [rawKey, rawValue] of Object.entries(this.asObject(value))) {
      const key = rawKey.trim().toLowerCase().replace(/[^a-z0-9_-]+/g, "_");
      if (!SOCIAL_LINK_KEY_PATTERN.test(key)) continue;

      const url = this.normalizeUrl(rawValue);
      if (url) links[key] = url;
    }

    return Object.keys(links).length > 0 ? links : undefined;
  }

  private normalizeUrl(value: unknown) {
    const raw = this.asString(value);
    if (!raw) return undefined;

    // Anything with another explicit scheme (javascript:, data:, mailto:, ...) is dropped.
    if (/^[a-z][a-z0-9+.-]*:/i.test(raw) && !/^https?:\/\//i.test(raw)) return undefined;

    const candidate = /^https?:\/\//i.test(raw) ? raw : `https://${raw}`;

    try {
      const url = new URL(candidate);
      if (url.protocol !== "http:" && url.protocol !== "https:") return undefined;
      if (!url.hostname.includes(".")) return undefined;
      return url.toString();
    } catch {
      return undefined;
    }
  }

  private getPositiveIntEnv(name: string, fallback: number) {
    const raw = process.env[name]?.trim();
    if (!raw) return fallback;

    const parsed = Number(raw);
    return Number.isInteger(parsed) && parsed > 0 ? parsed : fallback;
  }

  private delay(ms: number) {
    return new Promise((resolve) => setTimeout(resolve, ms));
  }
}
