import 'dotenv/config';
import mongoose from 'mongoose';
import { ensureCandidateEmailIndex } from '../features/candidates/candidate-indexes';

async function run() {
  const mongoUri = process.env.MONGODB_URI?.trim();

  if (!mongoUri) {
    throw new Error('MONGODB_URI is required');
  }

  await mongoose.connect(mongoUri);

  // The same repair also runs automatically when the API starts; this script lets you run it on demand.
  const result = await ensureCandidateEmailIndex();

  if (result.status === 'blocked') {
    console.error('Found candidates sharing the same email for the same recruiter:');
    for (const duplicate of result.duplicates) {
      console.error(`  uploadedBy=${duplicate.uploadedBy} email=${duplicate.email} (${duplicate.count} records)`);
    }
    throw new Error(
      'Aborting migration: resolve the duplicate candidates above, then run it again. No indexes were changed.'
    );
  }

  console.log(
    result.status === 'migrated'
      ? 'Dropped legacy index email_1 and created the per-workspace (uploadedBy, email) index.'
      : 'Legacy email index not found; candidate indexes are already correct.'
  );
}

run()
  .catch((error) => {
    console.error('Candidate index migration failed:', error);
    process.exitCode = 1;
  })
  .finally(async () => {
    await mongoose.disconnect();
  });
