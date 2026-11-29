import { Job } from './jobs.model';
import { CreateJobDto, JobStatus, UpdateJobDto } from './jobs.dto';
import { AppError } from '../../middleware/error';
import { parseObjectId } from '../../utils/object-id';
import { Session } from '../sessions/sessions.model';
import { Notification } from '../notifications/notification.model';

/**
 * Job lifecycle:
 *   draft  -> active   (first save on the review page)
 *   active -> closed
 *   closed -> active   (re-open)
 * A job can never go back to draft. Only active jobs can be screened.
 */
const ALLOWED_STATUS_TRANSITIONS: Record<JobStatus, JobStatus[]> = {
  draft: ['active'],
  active: ['closed'],
  closed: ['active'],
};

function assertStatusTransition(from: JobStatus, to: JobStatus) {
  if (from === to) return;

  if (to === 'draft') {
    throw new AppError('A job cannot be moved back to draft once it has been saved', 400);
  }

  if (!ALLOWED_STATUS_TRANSITIONS[from].includes(to)) {
    throw new AppError(`A ${from} job cannot be changed to ${to}`, 400);
  }
}

export class JobsService {

  async create(data: CreateJobDto, createdBy: string) {
    // Every job starts as a draft, regardless of what the client sends.
    const job = await Job.create({ ...data, status: 'draft', createdBy });
    return job;
  }

  async findAll(createdBy: string) {
    const jobs = await Job.find({ createdBy }).sort({ createdAt: -1 });
    return jobs;
  }

  async findOne(id: string, createdBy: string) {
    const jobId = parseObjectId(id, 'Job ID');
    const job = await Job.findOne({ _id: jobId, createdBy });
    if (!job) throw new AppError('Job not found', 404);
    return job;
  }

  async update(id: string, data: UpdateJobDto, createdBy: string) {
    const job = await this.findOne(id, createdBy);
    const { status, ...fields } = data;

    if (status !== undefined) {
      assertStatusTransition(job.status, status);
    }

    const nextMin = fields.minYearsExperience ?? job.minYearsExperience;
    const nextMax = fields.maxYearsExperience ?? job.maxYearsExperience;
    if (nextMax !== undefined && nextMax !== null && nextMax < nextMin) {
      throw new AppError('Maximum years of experience cannot be lower than the minimum', 422);
    }

    job.set(fields);
    if (status !== undefined) job.status = status;

    // save() runs schema validators on the modified paths.
    await job.save();
    return job;
  }

  async remove(id: string, createdBy: string) {
    const jobId = parseObjectId(id, 'Job ID');
    const job = await Job.findOneAndDelete({ _id: jobId, createdBy });
    if (!job) throw new AppError('Job not found', 404);
    await Promise.all([
      Session.deleteMany({ jobId: job._id, createdBy }),
      Notification.deleteMany({ user: createdBy, jobId: job._id }),
    ]);
  }
}
