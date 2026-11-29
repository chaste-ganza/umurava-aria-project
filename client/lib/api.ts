import type {
  AiSettings,
  AuthResponse,
  AuthUser,
  Candidate,
  ChangePasswordPayload,
  FeedbackAction,
  Job,
  ParsingSettings,
  Session,
  UpdateProfilePayload,
  UserSettings,
} from './types';

export interface Notification {
  _id: string;
  type: string;
  message: string;
  jobId?: string;
  read: boolean;
  createdAt: string;
}

// Production builds fall back to the hosted API; local development falls back to the local server.
const DEFAULT_API_BASE_URL =
  process.env.NODE_ENV === 'production'
    ? 'https://aria-backend-orgl.onrender.com/api'
    : 'http://localhost:4000/api';

export const API_BASE_URL = (process.env.NEXT_PUBLIC_API_BASE_URL || DEFAULT_API_BASE_URL).replace(/\/$/, '');

type RequestOptions = Omit<RequestInit, 'body'> & {
  token?: string | null;
  body?: unknown;
};

type ApiEnvelope<T> = {
  success: boolean;
  data: T;
  error?: string;
  message?: string;
};

export class ApiError extends Error {
  status: number;

  constructor(message: string, status: number) {
    super(message);
    this.name = 'ApiError';
    this.status = status;
  }
}

const NETWORK_ERROR_MESSAGE = 'Unable to reach the server. Check your connection and try again.';
const SERVER_ERROR_MESSAGE = 'Something went wrong on our side. Please try again in a moment.';
const SESSION_EXPIRED_MESSAGE = 'Your session has expired. Please sign in again.';

// Endpoints that legitimately answer 401 for reasons other than an invalid session.
const UNAUTHORIZED_HANDLER_EXCLUDED_PATHS = ['/auth/login', '/auth/register', '/settings/password'];

let unauthorizedHandler: (() => void) | null = null;

/** Registered by the AuthProvider: called when an authenticated request is rejected with 401. */
export function setUnauthorizedHandler(handler: (() => void) | null) {
  unauthorizedHandler = handler;
}

function fallbackMessageForStatus(status: number) {
  if (status >= 500) return SERVER_ERROR_MESSAGE;
  if (status === 401) return SESSION_EXPIRED_MESSAGE;
  if (status === 403) return 'You do not have permission to do that.';
  if (status === 404) return 'The requested item could not be found.';
  if (status === 409) return 'This conflicts with existing data. Refresh and try again.';
  if (status === 413) return 'The upload is too large.';
  if (status === 429) return 'Too many requests. Please wait a moment and try again.';
  return 'The request could not be completed. Please try again.';
}

async function request<T>(path: string, options: RequestOptions = {}) {
  const { token, body, ...init } = options;
  const headers = new Headers(init.headers);
  const isFormData = typeof FormData !== 'undefined' && body instanceof FormData;
  let requestBody: BodyInit | undefined;
  let isJsonBody = false;

  if (body == null) {
    requestBody = undefined;
  } else if (
    isFormData ||
    typeof body === 'string' ||
    body instanceof URLSearchParams ||
    body instanceof Blob ||
    body instanceof ArrayBuffer ||
    ArrayBuffer.isView(body)
  ) {
    requestBody = body as BodyInit;
  } else {
    requestBody = JSON.stringify(body);
    isJsonBody = true;
  }

  // Only declare JSON when we actually send JSON: bodyless GET/DELETE requests then stay
  // "simple" requests and skip an extra CORS preflight round-trip.
  if (isJsonBody && !headers.has('Content-Type')) {
    headers.set('Content-Type', 'application/json');
  }

  if (token) {
    headers.set('Authorization', `Bearer ${token}`);
  }

  let response: Response;
  try {
    response = await fetch(`${API_BASE_URL}${path}`, {
      ...init,
      headers,
      body: requestBody,
    });
  } catch {
    throw new ApiError(NETWORK_ERROR_MESSAGE, 0);
  }

  const raw = (await response.json().catch(() => null)) as ApiEnvelope<T> | null;

  if (!response.ok || !raw?.success) {
    const status = response.ok ? 500 : response.status;

    if (
      status === 401 &&
      token &&
      unauthorizedHandler &&
      !UNAUTHORIZED_HANDLER_EXCLUDED_PATHS.some((excluded) => path.startsWith(excluded))
    ) {
      unauthorizedHandler();
      throw new ApiError(SESSION_EXPIRED_MESSAGE, status);
    }

    // Never surface server-side failure details to users; 4xx messages are written for users.
    const serverMessage = status < 500 ? raw?.error ?? raw?.message : undefined;
    throw new ApiError(serverMessage || fallbackMessageForStatus(status), status);
  }

  return raw.data;
}

/** User-facing message for any error thrown while calling the API. */
export function getErrorMessage(error: unknown, fallback: string) {
  if (error instanceof ApiError) return error.message || fallback;
  return fallback;
}

export const api = {
  register: (payload: {
    firstName: string;
    lastName: string;
    username: string;
    email: string;
    password: string;
  }) =>
    request<AuthResponse>('/auth/register', {
      method: 'POST',
      body: payload,
    }),

  login: (identifier: string, password: string) =>
    request<AuthResponse>('/auth/login', {
      method: 'POST',
      body: { identifier, password },
    }),

  me: (token: string) =>
    request<AuthUser>('/auth/me', { token }),

  getSettings: (token: string) =>
    request<UserSettings>('/settings', { token }),

  updateProfile: (payload: UpdateProfilePayload, token: string) =>
    request<{ user: AuthUser; profile: UserSettings['profile'] }>('/settings/profile', {
      method: 'PATCH',
      body: payload,
      token,
    }),

  changePassword: (payload: ChangePasswordPayload, token: string) =>
    request<{ message: string }>('/settings/password', {
      method: 'POST',
      body: payload,
      token,
    }),

  updateAiSettings: (payload: AiSettings, token: string) =>
    request<AiSettings>('/settings/ai', {
      method: 'PATCH',
      body: payload,
      token,
    }),

  updateParsingSettings: (payload: ParsingSettings, token: string) =>
    request<ParsingSettings>('/settings/parsing', {
      method: 'PATCH',
      body: payload,
      token,
    }),

  clearSettingsData: (token: string) =>
    request<{ deleted: Record<string, number> }>('/settings/data', {
      method: 'DELETE',
      token,
    }),

  deleteAccount: (token: string) =>
    request<{ deleted: Record<string, number>; deletedAccount: boolean }>('/settings/account', {
      method: 'DELETE',
      token,
    }),

  getJobs: (token: string) =>
    request<Job[]>('/jobs', { token }),

  getJob: (jobId: string, token: string) =>
    request<Job>(`/jobs/${jobId}`, { token }),

  createJob: (payload: Record<string, unknown>, token: string) =>
    request<Job>('/jobs', { method: 'POST', body: payload, token }),

  updateJob: (jobId: string, payload: Record<string, unknown>, token: string) =>
    request<Job>(`/jobs/${jobId}`, { method: 'PATCH', body: payload, token }),

  deleteJob: (jobId: string, token: string) =>
    request<{ message: string }>(`/jobs/${jobId}`, { method: 'DELETE', token }),

  getCandidates: (token: string) =>
    request<Candidate[]>('/candidates', { token }),

  deleteCandidate: (candidateId: string, token: string) =>
    request<{ message: string }>(`/candidates/${candidateId}`, { method: 'DELETE', token }),

  searchCandidates: (query: string, token: string) =>
    request<Candidate[]>(`/candidates/search?q=${encodeURIComponent(query)}`, { token }),

  ingestCandidateCsv: (file: File, token: string) => {
    const formData = new FormData();
    formData.append('file', file);
    return request<{ succeeded: Candidate[]; failed: string[] }>('/candidates/ingest/csv', {
      method: 'POST',
      body: formData,
      token,
    });
  },

  ingestCandidatePdfs: (files: FileList | File[], token: string) => {
    const formData = new FormData();
    Array.from(files).forEach((file) => formData.append('resumes', file));
    return request<{ succeeded: Candidate[]; failed: string[] }>('/candidates/ingest/pdf', {
      method: 'POST',
      body: formData,
      token,
    });
  },

  getSessions: (token: string) =>
    request<Session[]>('/sessions', { token }),

  getSession: (sessionId: string, token: string) =>
    request<Session>(`/sessions/${sessionId}`, { token }),

  createSession: (payload: Record<string, unknown>, token: string) =>
    request<Session>('/sessions', { method: 'POST', body: payload, token }),

  runSession: (sessionId: string, token: string) =>
    request<{ message: string; sessionId: string }>(`/sessions/${sessionId}/run`, {
      method: 'POST',
      token,
    }),

  submitSessionFeedback: (
    sessionId: string,
    payload: { candidateId: string; action: FeedbackAction; adjustedScore?: number; reason?: string },
    token: string
  ) =>
    request<Session>(`/sessions/${sessionId}/feedback`, {
      method: 'POST',
      body: payload,
      token,
    }),

  getNotifications: (token: string) =>
    request<{ notifications: Notification[]; unreadCount: number }>('/notifications', { token }),

  markNotificationsRead: (token: string, id?: string) => {
    const endpoint = id ? `/notifications/${id}/read` : '/notifications/read';
    return request<{ success: boolean }>(endpoint, { method: 'PUT', token });
  },
};
