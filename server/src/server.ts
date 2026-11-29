import 'dotenv/config';
import type { Server } from 'http';
import mongoose from 'mongoose';
import app from './app';
import { Session } from './features/sessions/sessions.model';
import { ensureCandidateEmailIndex } from './features/candidates/candidate-indexes';

const PORT = process.env.PORT ?? 4000;
const DEFAULT_MONGO_MAX_POOL_SIZE = 20;
const DEFAULT_MONGO_MIN_POOL_SIZE = 2;
const DEFAULT_MONGO_SERVER_SELECTION_TIMEOUT_MS = 5000;
const DEFAULT_MONGO_SOCKET_TIMEOUT_MS = 45000;
const SHUTDOWN_TIMEOUT_MS = 10_000;

// Matches the formats accepted by jsonwebtoken / ms: "3600" (seconds) or "15m", "12h", "7d", ...
const JWT_EXPIRES_IN_PATTERN = /^\d+$|^\d+(\.\d+)?\s*(ms|s|m|h|d|w|y)$/i;

function getRequiredEnv(name: string): string {
  const value = process.env[name]?.trim();
  if (!value) {
    throw new Error(`${name} is required to start the server`);
  }
  return value;
}

function getPositiveIntEnv(name: string, fallback: number): number {
  const raw = process.env[name]?.trim();
  if (!raw) return fallback;

  const parsed = Number(raw);
  return Number.isInteger(parsed) && parsed > 0 ? parsed : fallback;
}

function validateOptionalEnv() {
  const expiresIn = process.env.JWT_EXPIRES_IN?.trim();
  if (expiresIn && !JWT_EXPIRES_IN_PATTERN.test(expiresIn)) {
    throw new Error('JWT_EXPIRES_IN must be a number of seconds or a duration like "7d", "12h", "30m"');
  }
}

/**
 * Screenings run in-process. If the server stopped while one was running
 * (deploy, crash, Render instance sleep), it would stay "processing" forever.
 */
async function recoverInterruptedSessions() {
  const result = await Session.updateMany(
    { status: 'processing' },
    {
      $set: {
        status: 'failed',
        error: 'Screening was interrupted because the server restarted. Please run it again.',
      },
    },
  );

  if (result.modifiedCount > 0) {
    console.warn(`Marked ${result.modifiedCount} interrupted screening session(s) as failed`);
  }
}

/**
 * Older databases enforce candidate email uniqueness across ALL workspaces, which makes imports
 * fail with "A candidate with this email already exists" when another recruiter already has that
 * person. Repair it on startup so deployments don't depend on a manual migration.
 * Never fatal: the API still starts if this cannot run.
 */
async function repairCandidateEmailIndex() {
  try {
    const result = await ensureCandidateEmailIndex();
    if (result.status === 'migrated') {
      console.log('Replaced the legacy global candidate email index with the per-workspace index');
    } else if (result.status === 'blocked') {
      console.error(
        'Legacy candidate email index NOT replaced: some workspaces contain duplicate candidate emails. ' +
          'Resolve them, then run `npm run migrate:candidate-email-index`.',
        result.duplicates,
      );
    }
  } catch (err) {
    console.error('Could not check the candidate email index:', err);
  }
}

function registerShutdown(server: Server) {
  let shuttingDown = false;

  const shutdown = (signal: string) => {
    if (shuttingDown) return;
    shuttingDown = true;
    console.log(`${signal} received, shutting down gracefully`);

    const forceExit = setTimeout(() => {
      console.error('Graceful shutdown timed out, forcing exit');
      process.exit(1);
    }, SHUTDOWN_TIMEOUT_MS);
    forceExit.unref();

    server.close(() => {
      mongoose
        .disconnect()
        .catch((err) => console.error('Error while disconnecting from MongoDB:', err))
        .finally(() => process.exit(0));
    });
  };

  process.on('SIGTERM', () => shutdown('SIGTERM'));
  process.on('SIGINT', () => shutdown('SIGINT'));
}

process.on('unhandledRejection', (reason) => {
  console.error('[Unhandled Rejection]', reason);
});

async function bootstrap() {
  const mongoUri = getRequiredEnv('MONGODB_URI');
  getRequiredEnv('JWT_SECRET');
  getRequiredEnv('GEMINI_API_KEY');
  getRequiredEnv('CORS_ORIGIN');
  validateOptionalEnv();

  await mongoose.connect(mongoUri, {
    maxPoolSize: getPositiveIntEnv('MONGO_MAX_POOL_SIZE', DEFAULT_MONGO_MAX_POOL_SIZE),
    minPoolSize: getPositiveIntEnv('MONGO_MIN_POOL_SIZE', DEFAULT_MONGO_MIN_POOL_SIZE),
    serverSelectionTimeoutMS: getPositiveIntEnv(
      'MONGO_SERVER_SELECTION_TIMEOUT_MS',
      DEFAULT_MONGO_SERVER_SELECTION_TIMEOUT_MS,
    ),
    socketTimeoutMS: getPositiveIntEnv(
      'MONGO_SOCKET_TIMEOUT_MS',
      DEFAULT_MONGO_SOCKET_TIMEOUT_MS,
    ),
  });
  console.log('Connected to MongoDB');

  await recoverInterruptedSessions();
  await repairCandidateEmailIndex();

  const server = app.listen(PORT, (err?: Error) => {
    if (err) {
      console.error('Failed to start HTTP server:', err);
      process.exit(1);
    }
    console.log(`ARIA API running on http://localhost:${PORT}`);
  });

  registerShutdown(server);
}

bootstrap().catch((err) => {
  console.error('Failed to start server:', err);
  process.exit(1);
});
