import { Notification } from './notification.model';
import { Job } from '../jobs/jobs.model';
import mongoose from 'mongoose';
import { AppError } from '../../middleware/error';
import { parseObjectId } from '../../utils/object-id';

const STALE_JOB_DAYS = 7;
const STALE_JOB_TYPE = 'stale_job';

export class NotificationService {
  async createNotification(data: {
    user: string;
    type: string;
    message: string;
    jobId?: string;
  }) {
    const notification = new Notification({
      user: new mongoose.Types.ObjectId(data.user),
      type: data.type,
      message: data.message,
      ...(data.jobId && { jobId: new mongoose.Types.ObjectId(data.jobId) }),
    });
    return notification.save();
  }

  async getUserNotifications(userId: string, limit = 10) {
    // Generating reminders is a side effect; it must never break reading notifications.
    try {
      await this.checkStaleJobs(userId);
    } catch (err) {
      console.error('[notifications] Stale job check failed:', err);
    }

    const user = new mongoose.Types.ObjectId(userId);
    const [notifications, unreadCount] = await Promise.all([
      Notification.find({ user }).sort({ createdAt: -1 }).limit(limit).exec(),
      Notification.countDocuments({ user, read: false }),
    ]);

    return { notifications, unreadCount };
  }

  async markAsRead(userId: string, notificationId?: string) {
    const user = new mongoose.Types.ObjectId(userId);

    if (notificationId !== undefined) {
      const id = parseObjectId(notificationId, 'Notification ID');
      const updated = await Notification.findOneAndUpdate({ _id: id, user }, { read: true });
      if (!updated) throw new AppError('Notification not found', 404);
    } else {
      await Notification.updateMany({ user, read: false }, { read: true });
    }
    return { success: true };
  }

  /**
   * Active jobs that have been open for STALE_JOB_DAYS without a single screening session
   * get one reminder each. Single aggregate + idempotent upserts (no N+1, no duplicates).
   */
  private async checkStaleJobs(userId: string) {
    const user = new mongoose.Types.ObjectId(userId);
    const cutoff = new Date(Date.now() - STALE_JOB_DAYS * 24 * 60 * 60 * 1000);

    const staleJobs = await Job.aggregate<{ _id: mongoose.Types.ObjectId; title: string }>([
      { $match: { createdBy: user, status: 'active', createdAt: { $lt: cutoff } } },
      {
        $lookup: {
          from: 'sessions',
          let: { jobId: '$_id' },
          pipeline: [{ $match: { $expr: { $eq: ['$jobId', '$$jobId'] } } }, { $limit: 1 }, { $project: { _id: 1 } }],
          as: 'sessions',
        },
      },
      { $match: { sessions: { $size: 0 } } },
      { $project: { _id: 1, title: 1 } },
    ]);

    if (staleJobs.length === 0) return;

    try {
      await Notification.bulkWrite(
        staleJobs.map((job) => ({
          updateOne: {
            filter: { user, jobId: job._id, type: STALE_JOB_TYPE },
            update: {
              $setOnInsert: {
                user,
                jobId: job._id,
                type: STALE_JOB_TYPE,
                message: `Your job "${job.title}" has been active for ${STALE_JOB_DAYS} days with no screenings yet.`,
                read: false,
              },
            },
            upsert: true,
          },
        })),
        { ordered: false }
      );
    } catch (err) {
      // A concurrent request may have inserted the same reminder first (unique index); that's fine.
      if ((err as { code?: number }).code !== 11000) throw err;
    }
  }
}
