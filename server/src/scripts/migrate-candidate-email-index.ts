import 'dotenv/config';
import mongoose from 'mongoose';
import { Candidate } from '../features/candidates/candidates.model';

async function run() {
  const mongoUri = process.env.MONGODB_URI?.trim();

  if (!mongoUri) {
    throw new Error('MONGODB_URI is required');
  }

  await mongoose.connect(mongoUri);

  // The new unique index is per recruiter: (uploadedBy, email). If duplicates exist, creating it
  // would fail AFTER the legacy index was dropped, leaving no uniqueness at all. Check first.
  const duplicates = await Candidate.aggregate<{
    _id: { uploadedBy: mongoose.Types.ObjectId; email: string };
    count: number;
  }>([
    { $group: { _id: { uploadedBy: '$uploadedBy', email: '$email' }, count: { $sum: 1 } } },
    { $match: { count: { $gt: 1 } } },
    { $limit: 20 },
  ]);

  if (duplicates.length > 0) {
    console.error('Found candidates sharing the same email for the same recruiter:');
    for (const duplicate of duplicates) {
      console.error(
        `  uploadedBy=${duplicate._id.uploadedBy} email=${duplicate._id.email} (${duplicate.count} records)`
      );
    }
    throw new Error(
      'Aborting migration: resolve the duplicate candidates above, then run it again. No indexes were changed.'
    );
  }

  const indexes = await Candidate.collection.indexes();
  const legacyEmailIndex = indexes.find(
    (index) => index.name === 'email_1' && index.unique === true
  );

  const legacyEmailIndexName = legacyEmailIndex?.name;

  if (legacyEmailIndexName) {
    await Candidate.collection.dropIndex(legacyEmailIndexName);
    console.log(`Dropped legacy index: ${legacyEmailIndexName}`);
  } else {
    console.log('Legacy email index not found, skipping drop.');
  }

  await Candidate.syncIndexes();
  console.log('Candidate indexes are now in sync.');
}

run()
  .catch((error) => {
    console.error('Candidate index migration failed:', error);
    process.exitCode = 1;
  })
  .finally(async () => {
    await mongoose.disconnect();
  });
