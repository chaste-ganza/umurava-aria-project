import { API_BASE_URL } from './api';
import type { Candidate, CandidateExperience, CandidateSkill, Job, JobStatus, Session, SessionCandidate, SessionStatus } from './types';


export function getCandidateName(candidate: Pick<Candidate | SessionCandidate, 'firstName' | 'lastName'>) {
  return `${candidate.firstName} ${candidate.lastName}`.trim();
}

export function getCandidateInitials(candidate: Pick<Candidate | SessionCandidate, 'firstName' | 'lastName'>) {
  return `${candidate.firstName?.[0] ?? ''}${candidate.lastName?.[0] ?? ''}`.trim().toUpperCase() || '?';
}

export function getYear(value?: string) {
  if (!value) return null;
  const match = value.match(/\b(19|20)\d{2}\b/);
  if (match) return Number(match[0]);

  const parsed = new Date(value);
  const year = parsed.getFullYear();
  return Number.isNaN(year) ? null : year;
}

export function getCandidateYearsExperience(experience: CandidateExperience[]) {
  return experience.reduce((total, item) => {
    const startYear = getYear(item.startDate);
    if (!startYear) return total;

    const endYear = item.isCurrent ? new Date().getFullYear() : (getYear(item.endDate) ?? new Date().getFullYear());
    return total + Math.max(0, endYear - startYear);
  }, 0);
}

export function formatJobStatus(status: JobStatus) {
  switch (status) {
    case 'draft':
      return 'Draft';
    case 'active':
      return 'Active';
    case 'closed':
      return 'Closed';
    default:
      return status;
  }
}

export function formatSessionStatus(status: SessionStatus) {
  switch (status) {
    case 'pending':
      return 'Pending';
    case 'processing':
      return 'Running';
    case 'completed':
      return 'Completed';
    case 'failed':
      return 'Failed';
    default:
      return status;
  }
}

export function formatExperienceLevel(level: Job['experienceLevel']) {
  switch (level) {
    case 'junior':
      return 'Junior';
    case 'mid':
      return 'Mid';
    case 'senior':
      return 'Senior';
    case 'lead':
      return 'Lead';
    case 'principal':
      return 'Principal';
    default:
      return level;
  }
}

export function getJobId(session: Session) {
  if (typeof session.jobId === 'string') return session.jobId;
  if (!session.jobId || typeof session.jobId !== 'object') return '';
  return '_id' in session.jobId && typeof session.jobId._id === 'string' ? session.jobId._id : '';
}

export function getJobTitle(session: Session) {
  if (typeof session.jobId === 'string') return 'Unknown job';
  if (!session.jobId || typeof session.jobId !== 'object') return 'Unknown job';
  return typeof session.jobId.title === 'string' ? session.jobId.title : 'Unknown job';
}

export function getSessionCandidateCount(session: Session) {
  return session.candidateIds.length;
}

/** Best final score of a completed session, or null when there is nothing meaningful to show yet. */
export function getSessionTopScore(session: Session): number | null {
  if (session.status !== 'completed' || session.rankedResults.length === 0) return null;
  const scores = session.rankedResults
    .map((result) => result.finalScore)
    .filter((score): score is number => typeof score === 'number' && Number.isFinite(score));
  return scores.length > 0 ? Math.max(...scores) : null;
}

export function formatSessionTopScore(session: Session) {
  const score = getSessionTopScore(session);
  return score === null ? '—' : `${Math.round(score)}%`;
}

const MAX_VISIBLE_IMPORT_FAILURES = 5;
const TECHNICAL_ERROR_PATTERN =
  /E11000|Cast to|ValidationError|ZodError|TypeError|ReferenceError|SyntaxError|ENOENT|EXDEV|EACCES|stack|\bat\s+\S+\s*\(|[{}[\]]|https?:\/\/|\/[\w.-]+\/[\w.-]+/i;

/**
 * Converts per-file/per-row import failures returned by the server into short, user-safe lines.
 * Anything that looks like an internal error is replaced by a generic line.
 */
export function summarizeImportFailures(failed: string[] | undefined | null): string[] {
  const items = Array.isArray(failed) ? failed.filter((item) => typeof item === 'string' && item.trim()) : [];
  if (items.length === 0) return [];

  const lines = items.slice(0, MAX_VISIBLE_IMPORT_FAILURES).map((item) => {
    const text = item.trim();
    if (text.length > 160 || TECHNICAL_ERROR_PATTERN.test(text)) {
      return 'One item could not be processed. Check the file format and contents.';
    }
    return text;
  });

  const remaining = items.length - lines.length;
  if (remaining > 0) {
    lines.push(`…and ${remaining} more could not be imported.`);
  }

  return lines;
}

export function formatRelativeDate(value: string) {
  const date = new Date(value);
  if (Number.isNaN(date.getTime())) return 'Unknown';
  return new Intl.DateTimeFormat(undefined, {
    month: 'short',
    day: 'numeric',
    year: 'numeric',
  }).format(date);
}

export function buildCandidateCvUrl(
  candidate: Pick<Candidate | SessionCandidate, 'firstName' | 'lastName' | 'email' | 'headline' | 'location'> & {
    _id?: string;
    bio?: string;
    skills?: CandidateSkill[];
    sourceDocument?: { originalName: string };
  },
  token?: string | null
) {
  if (candidate._id && token && candidate.sourceDocument) {
    return `${API_BASE_URL}/candidates/${candidate._id}/document?token=${encodeURIComponent(token)}`;
  }

  const content = [
    `${getCandidateName(candidate)} CV`,
    `Email: ${candidate.email}`,
    `Headline: ${candidate.headline}`,
    `Location: ${candidate.location}`,
    '',
    candidate.bio ?? 'No summary available.',
    '',
    `Skills: ${candidate.skills?.map((skill) => skill.name).join(', ') || 'None listed'}`,
  ].join('\n');

  return `data:text/plain;charset=utf-8,${encodeURIComponent(content)}`;
}
