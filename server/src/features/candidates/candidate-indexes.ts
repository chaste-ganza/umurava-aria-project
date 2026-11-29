import mongoose from 'mongoose';
import { Candidate } from './candidates.model';

const LEGACY_EMAIL_INDEX = 'email_1';

export type CandidateEmailIndexResult =
  | { status: 'ok' }
  | { status: 'migrated' }
  | { status: 'blocked'; duplicates: Array<{ uploadedBy: string; email: string; count: number }> };

/**
 * Candidate emails must be unique per recruiter workspace (uploadedBy + email).
 *
 * Older databases still carry a GLOBAL unique index on `email`, which rejects a candidate in one
 * workspace whenever the same email exists in any other workspace ("A candidate with this email
 * already exists" on import). This replaces it with the per-workspace index.
 *
 * Safe to run repeatedly. It never drops anything if per-workspace duplicates exist, because the
 * per-workspace unique index could then not be built and the collection would lose uniqueness.
 */
export async function ensureCandidateEmailIndex(): Promise<CandidateEmailIndexResult> {
  const indexes = await Candidate.collection.indexes().catch((error: { codeName?: string }) => {
    // A fresh database has no collection yet: nothing to migrate.
    if (error?.codeName === 'NamespaceNotFound') return [];
    throw error;
  });

  const legacyIndex = indexes.find(
    (index) => index.name === LEGACY_EMAIL_INDEX && index.unique === true,
  );

  if (!legacyIndex) {
    return { status: 'ok' };
  }

  const duplicates = await Candidate.aggregate<{
    _id: { uploadedBy: mongoose.Types.ObjectId; email: string };
    count: number;
  }>([
    { $group: { _id: { uploadedBy: '$uploadedBy', email: '$email' }, count: { $sum: 1 } } },
    { $match: { count: { $gt: 1 } } },
    { $limit: 20 },
  ]);

  if (duplicates.length > 0) {
    return {
      status: 'blocked',
      duplicates: duplicates.map((duplicate) => ({
        uploadedBy: String(duplicate._id.uploadedBy),
        email: duplicate._id.email,
        count: duplicate.count,
      })),
    };
  }

  await Candidate.collection.dropIndex(LEGACY_EMAIL_INDEX);
  // Builds the schema's indexes (including uploadedBy + email) without dropping any others.
  await Candidate.createIndexes();
  return { status: 'migrated' };
}
