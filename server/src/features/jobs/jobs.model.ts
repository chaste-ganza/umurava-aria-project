import mongoose, { Schema } from 'mongoose';
import { IJob } from './jobs.types';

const JobSchema = new Schema<IJob>(
  {
    title: { type: String, required: true },
    department: { type: String, default: 'General' },
    description: { type: String, required: true },
    requiredSkills: { type: [String], default: [] },
    niceToHaveSkills: { type: [String], default: [] },
    experienceLevel: {
      type: String,
      enum: ['junior', 'mid', 'senior', 'lead', 'principal'],
      required: true,
    },
    minYearsExperience: { type: Number, required: true, min: 0 },
    maxYearsExperience: { type: Number, min: 0 },
    location: { type: String, required: true },
    remote: { type: Boolean, default: false },
    hardRequirements: { type: [String], default: [] },
    employmentType: { type: String, enum: ['Full-time', 'Part time', 'Contract'] },
    educationMinimum: { type: String, enum: ['High school', 'Diploma', 'Bachelors', 'Masters', 'PhD'] },
    status: {
      type: String,
      enum: ['draft', 'active', 'closed'],
      default: 'draft',
    },
    createdBy: { type: Schema.Types.ObjectId, ref: 'User', required: true },
  },
  { timestamps: true }
);

JobSchema.index({ createdBy: 1, createdAt: -1 });

export const Job = mongoose.model<IJob>('Job', JobSchema);
