import fs from 'fs/promises';
import path from 'path';
import { Candidate } from './candidates.model';
import { CreateCandidateDto, IngestCandidateDto, UpdateCandidateDto } from './candidates.dto';
import { CandidateSourceDocument, ICandidate } from './candidates.types';
import { AppError, toSafeMessage } from '../../middleware/error';
import { parseObjectId } from '../../utils/object-id';
import {
  DEFAULT_PARSING_PREFERENCES,
  NormalizeService,
  ParsingPreferences,
} from '../../ai/normalize.service';
import { NotificationService } from '../notifications/notification.service';
import { User } from '../auth/auth.model';
import { deleteStoredDocument, persistUploadedDocument } from './candidate-documents';

const normalizeService = new NormalizeService();
const notificationService = new NotificationService();

// Gemini calls per upload in flight at once (each resume is one call).
const PDF_CONCURRENCY = 4;
// Database writes per spreadsheet in flight at once.
const ROW_CONCURRENCY = 5;
const MAX_SEARCH_QUERY_LENGTH = 200;

// Internal storage details never leave the server.
const PUBLIC_LIST_PROJECTION = '-evaluationHistory -sourceDocument.path -sourceDocument.storedName';
const PUBLIC_DETAIL_PROJECTION = '-sourceDocument.path -sourceDocument.storedName';

type CandidateSource = 'manual_entry' | 'pdf_resume' | 'csv_upload';
type CreateResult = { candidate: ICandidate; created: boolean };

/** Runs `worker` over `items` with at most `limit` in flight; results keep the input order. */
async function mapWithConcurrency<T, R>(
  items: T[],
  limit: number,
  worker: (item: T, index: number) => Promise<R>,
): Promise<PromiseSettledResult<R>[]> {
  const results: PromiseSettledResult<R>[] = new Array(items.length);
  let nextIndex = 0;

  async function run() {
    while (nextIndex < items.length) {
      const index = nextIndex;
      nextIndex += 1;
      try {
        results[index] = { status: 'fulfilled', value: await worker(items[index], index) };
      } catch (reason) {
        results[index] = { status: 'rejected', reason };
      }
    }
  }

  await Promise.all(Array.from({ length: Math.min(limit, items.length) }, run));
  return results;
}

function isDuplicateKeyError(error: unknown) {
  const code = (error as { code?: unknown } | null)?.code;
  return code === 11000 || code === '11000';
}

export class CandidatesService {

  async create(data: CreateCandidateDto, uploadedBy: string) {
    const { candidate, created } = await this.createCandidate(data, uploadedBy, 'manual_entry');
    if (!created) {
      throw new AppError('A candidate with this email already exists in your workspace', 409);
    }
    return this.toPublic(candidate);
  }

  /**
   * Creates a candidate, or returns the existing one with the same email in this workspace.
   * For PDF uploads the file is only persisted once we know where it belongs, and removed
   * again if the candidate could not be saved.
   */
  private async createCandidate(
    data: CreateCandidateDto | IngestCandidateDto,
    uploadedBy: string,
    source: CandidateSource,
    options: { file?: Express.Multer.File; extractionWarnings?: string[] } = {},
  ): Promise<CreateResult> {
    const normalizedData = this.normalizeCandidatePayload(data);
    const existing = await Candidate.findOne({ uploadedBy, email: normalizedData.email });

    if (existing) {
      // A re-uploaded resume replaces that person's previous resume. Spreadsheet rows never
      // touch an existing candidate's document.
      if (source === 'pdf_resume' && options.file) {
        await this.replaceCandidateDocument(existing, await persistUploadedDocument(options.file));
      }
      return { candidate: existing, created: false };
    }

    let sourceDocument: CandidateSourceDocument | undefined;
    if (source === 'pdf_resume' && options.file) {
      sourceDocument = await persistUploadedDocument(options.file);
    }

    try {
      const candidate = await Candidate.create({
        ...normalizedData,
        source,
        ...(sourceDocument ? { sourceDocument } : {}),
        ...(options.extractionWarnings?.length ? { extractionWarnings: options.extractionWarnings } : {}),
        uploadedBy,
        extractionConfidence: 1,
      });

      return { candidate, created: true };
    } catch (error) {
      if (isDuplicateKeyError(error)) {
        // Another row/upload created the same email in the meantime: treat it as existing.
        const winner = await Candidate.findOne({ uploadedBy, email: normalizedData.email });
        if (winner) {
          if (sourceDocument) {
            await this.replaceCandidateDocument(winner, sourceDocument);
          }
          return { candidate: winner, created: false };
        }
      }

      await deleteStoredDocument(sourceDocument?.path);
      throw error;
    }
  }

  async findAll(uploadedBy: string) {
    return Candidate.find({ uploadedBy })
      .select(PUBLIC_LIST_PROJECTION)
      .sort({ createdAt: -1 })
      .lean();
  }

  async findOne(id: string, uploadedBy: string) {
    const candidateId = parseObjectId(id, 'Candidate ID');
    const candidate = await Candidate.findOne({ _id: candidateId, uploadedBy })
      .select(PUBLIC_DETAIL_PROJECTION)
      .lean();
    if (!candidate) throw new AppError('Candidate not found', 404);
    return candidate;
  }

  async update(id: string, data: UpdateCandidateDto, uploadedBy: string) {
    const candidateId = parseObjectId(id, 'Candidate ID');
    const normalizedData = this.normalizeCandidatePayload(data);

    if (normalizedData.email) {
      const existing = await Candidate.exists({
        _id: { $ne: candidateId },
        uploadedBy,
        email: normalizedData.email,
      });

      if (existing) {
        throw new AppError('A candidate with this email already exists in your workspace', 409);
      }
    }

    try {
      const candidate = await Candidate.findOneAndUpdate(
        { _id: candidateId, uploadedBy },
        { $set: normalizedData },
        { returnDocument: 'after', runValidators: true }
      )
        .select(PUBLIC_DETAIL_PROJECTION)
        .lean();
      if (!candidate) throw new AppError('Candidate not found', 404);
      return candidate;
    } catch (error) {
      if (isDuplicateKeyError(error)) {
        throw new AppError('A candidate with this email already exists in your workspace', 409);
      }
      throw error;
    }
  }

  async remove(id: string, uploadedBy: string) {
    const candidateId = parseObjectId(id, 'Candidate ID');
    const candidate = await Candidate.findOneAndDelete({ _id: candidateId, uploadedBy });
    if (!candidate) throw new AppError('Candidate not found', 404);
    await this.cleanupCandidateDocument(candidate);
  }

  async getDocument(id: string, uploadedBy: string) {
    const candidateId = parseObjectId(id, 'Candidate ID');
    const candidate = await Candidate.findOne({ _id: candidateId, uploadedBy }).select('sourceDocument firstName lastName');
    if (!candidate) throw new AppError('Candidate not found', 404);
    if (!candidate.sourceDocument?.path) {
      throw new AppError('No uploaded document is available for this candidate', 404);
    }

    return {
      candidate,
      filePath: path.resolve(candidate.sourceDocument.path),
      document: candidate.sourceDocument,
    };
  }

  async search(query: unknown, uploadedBy: string) {
    if (typeof query !== 'string') return [];
    const trimmed = query.trim().slice(0, MAX_SEARCH_QUERY_LENGTH);
    if (!trimmed) return [];

    return Candidate.find({
      uploadedBy,
      $text: { $search: trimmed },
    })
      .select(PUBLIC_LIST_PROJECTION)
      .lean();
  }

  async ingestPDFs(files: Express.Multer.File[], uploadedBy: string) {
    const preferences = await this.getParsingPreferences(uploadedBy);

    const results = await mapWithConcurrency(files, PDF_CONCURRENCY, async (file) => {
      try {
        const buffer = await fs.readFile(file.path);
        const { data, warnings } = await normalizeService.fromPDF(buffer, preferences);
        return await this.createCandidate(data, uploadedBy, 'pdf_resume', {
          file,
          extractionWarnings: warnings,
        });
      } catch (error) {
        throw new Error(`${file.originalname}: ${this.describeIngestFailure(error, 'Could not read this resume. Please try again.')}`);
      } finally {
        await this.cleanupUploadedFile(file.path);
      }
    });

    return this.summarizeIngest(results, uploadedBy, {
      createdMessage: (created, existing) =>
        `Successfully imported ${created} new candidate${created === 1 ? '' : 's'} from PDF resumes` +
        (existing > 0 ? ` (${existing} already in your workspace).` : '.'),
      existingOnlyMessage: (existing) =>
        `${existing} uploaded resume${existing === 1 ? ' belongs' : 's belong'} to candidates already in your workspace.`,
      failedMessage: (failed) => `Failed to parse ${failed} PDF resume${failed === 1 ? '' : 's'}.`,
    });
  }

  async ingestCSV(file: Express.Multer.File, uploadedBy: string) {
    try {
      const extension = path.extname(file.originalname).toLowerCase();
      if (extension !== '.csv' && extension !== '.xlsx') {
        throw new AppError('Only .csv or .xlsx files are supported.', 400);
      }

      const buffer = await fs.readFile(file.path);
      const [rows, preferences] = await Promise.all([
        normalizeService.parseSpreadsheet(buffer, extension),
        this.getParsingPreferences(uploadedBy),
      ]);

      // Each row is validated on its own: a bad row is reported, the rest are still imported.
      // The spreadsheet itself is not anyone's CV, so it is never attached to candidates.
      const results = await mapWithConcurrency(rows, ROW_CONCURRENCY, async (row) => {
        try {
          const { data, warnings } = normalizeService.fromSpreadsheetRow(row, preferences);
          return await this.createCandidate(data, uploadedBy, 'csv_upload', {
            extractionWarnings: warnings,
          });
        } catch (error) {
          throw new Error(`Row ${row.rowNumber}: ${this.describeIngestFailure(error, 'Could not import this row.')}`);
        }
      });

      return await this.summarizeIngest(results, uploadedBy, {
        createdMessage: (created, existing) =>
          `Successfully imported ${created} new candidate${created === 1 ? '' : 's'} from CSV/Excel` +
          (existing > 0 ? ` (${existing} already in your workspace).` : '.'),
        existingOnlyMessage: (existing) =>
          `All ${existing} candidate${existing === 1 ? ' is' : 's are'} already in your workspace.`,
        failedMessage: (failed) => `Failed to import ${failed} row${failed === 1 ? '' : 's'} from CSV/Excel.`,
      });
    } finally {
      await this.cleanupUploadedFile(file.path);
    }
  }

  private async summarizeIngest(
    results: PromiseSettledResult<CreateResult>[],
    uploadedBy: string,
    messages: {
      createdMessage: (created: number, existing: number) => string;
      existingOnlyMessage: (existing: number) => string;
      failedMessage: (failed: number) => string;
    },
  ) {
    const succeeded: ICandidate[] = [];
    const failed: string[] = [];
    let createdCount = 0;
    const seen = new Set<string>();

    for (const result of results) {
      if (result.status === 'fulfilled') {
        const id = String(result.value.candidate._id);
        if (result.value.created) createdCount += 1;
        // The same person can appear twice in one file: return them once.
        if (!seen.has(id)) {
          seen.add(id);
          succeeded.push(result.value.candidate);
        }
      } else {
        failed.push(result.reason instanceof Error ? result.reason.message : 'Could not import this entry.');
      }
    }

    const existingCount = succeeded.length - createdCount;

    if (createdCount > 0) {
      await this.notifySafely(uploadedBy, 'applicants_added', messages.createdMessage(createdCount, existingCount));
    } else if (existingCount > 0) {
      await this.notifySafely(uploadedBy, 'applicants_added', messages.existingOnlyMessage(existingCount));
    }

    if (failed.length > 0) {
      await this.notifySafely(uploadedBy, 'parsing_failed', messages.failedMessage(failed.length));
    }

    return { succeeded: succeeded.map((candidate) => this.toPublic(candidate)), failed };
  }

  /** Short, user-safe reason for a failed file/row. Raw errors only go to the server log. */
  private describeIngestFailure(error: unknown, fallback: string) {
    if (error instanceof AppError && error.statusCode < 500) {
      return error.message;
    }
    if (isDuplicateKeyError(error)) {
      return 'A candidate with this email already exists.';
    }
    console.error('[Candidate ingest] Unexpected failure:', error);
    return toSafeMessage(error, fallback);
  }

  private async notifySafely(user: string, type: string, message: string) {
    try {
      await notificationService.createNotification({ user, type, message });
    } catch (error) {
      console.error('[Candidate ingest] Failed to create notification:', error);
    }
  }

  private async getParsingPreferences(userId: string): Promise<ParsingPreferences> {
    try {
      const user = await User.findById(userId).select('preferences.parsing').lean();
      const parsing = (user as { preferences?: { parsing?: Partial<ParsingPreferences> } } | null)
        ?.preferences?.parsing;

      return {
        fields: { ...DEFAULT_PARSING_PREFERENCES.fields, ...(parsing?.fields ?? {}) },
        fallbackBehavior: parsing?.fallbackBehavior === 'blank' ? 'blank' : DEFAULT_PARSING_PREFERENCES.fallbackBehavior,
      };
    } catch (error) {
      console.error('[Candidate ingest] Could not load parsing preferences, using defaults:', error);
      return DEFAULT_PARSING_PREFERENCES;
    }
  }

  /** Plain object without internal storage details (file path, stored file name). */
  private toPublic(candidate: ICandidate) {
    const plain = candidate.toObject() as Record<string, unknown> & {
      sourceDocument?: Partial<CandidateSourceDocument>;
    };
    if (plain.sourceDocument) {
      const { path: _path, storedName: _storedName, ...publicDocument } = plain.sourceDocument;
      plain.sourceDocument = publicDocument;
    }
    delete plain.evaluationHistory;
    return plain;
  }

  private async cleanupUploadedFile(filePath?: string) {
    if (!filePath) return;

    try {
      await fs.unlink(filePath);
    } catch {
      // Ignore cleanup failures for already-removed / already-moved temp files.
    }
  }

  private normalizeCandidatePayload<T extends CreateCandidateDto | IngestCandidateDto | UpdateCandidateDto>(
    data: T
  ): T {
    if (!data.email) {
      return data;
    }

    return {
      ...data,
      email: data.email.trim().toLowerCase(),
    };
  }

  private async replaceCandidateDocument(candidate: ICandidate, nextDocument: CandidateSourceDocument) {
    const previousPath = candidate.sourceDocument?.path;
    candidate.sourceDocument = nextDocument;

    try {
      await candidate.save();
    } catch (error) {
      await deleteStoredDocument(nextDocument.path);
      throw error;
    }

    const duplicateCount = previousPath
      ? await Candidate.countDocuments({ _id: { $ne: candidate._id }, 'sourceDocument.path': previousPath })
      : 0;

    if (previousPath && duplicateCount === 0 && previousPath !== nextDocument.path) {
      await deleteStoredDocument(previousPath);
    }
  }

  private async cleanupCandidateDocument(candidate: ICandidate) {
    const documentPath = candidate.sourceDocument?.path;
    if (!documentPath) return;

    const duplicateCount = await Candidate.countDocuments({ 'sourceDocument.path': documentPath });
    if (duplicateCount === 0) {
      await deleteStoredDocument(documentPath);
    }
  }
}
