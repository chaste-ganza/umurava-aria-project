import express from 'express';
import cors from 'cors';
import helmet from 'helmet';
import morgan from 'morgan';
import { errorHandler } from './middleware/error'
import authRouter from './features/auth/auth.routes'
import jobsRouter from './features/jobs/jobs.routes'
import candidatesRouter from './features/candidates/candidates.routes'
import sessionsRouter from './features/sessions/sessions.routes'
import notificationsRouter from './features/notifications/notification.routes'
import settingsRouter from './features/settings/settings.routes'

const app = express();

// Accepts a single origin or a comma-separated list (e.g. "http://localhost:3000,https://app.example.com").
const corsOrigins = (process.env.CORS_ORIGIN ?? '')
  .split(',')
  .map((origin) => origin.trim().replace(/\/$/, ''))
  .filter(Boolean);

// Never write bearer tokens passed as ?token= (document links) to the logs.
morgan.token('safe-url', (req: express.Request) =>
  (req.originalUrl ?? req.url ?? '').replace(/([?&]token=)[^&]*/gi, '$1[redacted]'),
);

app.use(helmet());
app.use(cors({ origin: corsOrigins.length > 1 ? corsOrigins : corsOrigins[0] }));
// Largest legitimate JSON payload is a profile photo data URL (capped at ~2MB of base64).
app.use(express.json({ limit: '5mb' }));
app.use(express.urlencoded({ extended: true, limit: '1mb' }));
app.use(morgan(':method :safe-url :status :response-time ms - :res[content-length]'));

app.get('/health', (_req, res) => {
  res.json({ status: 'ok', name: 'ARIA API' });
});

app.use('/api/auth', authRouter)
app.use('/api/jobs', jobsRouter)
app.use('/api/candidates', candidatesRouter)
app.use('/api/sessions', sessionsRouter)
app.use('/api/notifications', notificationsRouter)
app.use('/api/settings', settingsRouter)

app.use((_req, res) => {
  res.status(404).json({ success: false, error: 'Route not found' });
});

app.use(errorHandler)

export default app;
