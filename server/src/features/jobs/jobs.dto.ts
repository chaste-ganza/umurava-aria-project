import { z } from 'zod';

export const JOB_STATUSES = ['draft', 'active', 'closed'] as const;
export const EMPLOYMENT_TYPES = ['Full-time', 'Part time', 'Contract'] as const;
export const EDUCATION_LEVELS = ['High school', 'Diploma', 'Bachelors', 'Masters', 'PhD'] as const;

// Field shapes WITHOUT defaults. Zod v4 still applies `.default()` inside `.partial()`,
// so the update DTO must be built from these, otherwise a PATCH wipes omitted fields.
const jobFields = {
  title: z.string().trim().min(3, 'Title must be at least 3 characters'),
  department: z.string().trim().optional(),
  description: z.string().trim().min(10, 'Description must be at least 10 characters'),
  requiredSkills: z.array(z.string().trim().min(1)).min(1, 'At least one required skill'),
  niceToHaveSkills: z.array(z.string().trim().min(1)),
  experienceLevel: z.enum(['junior', 'mid', 'senior', 'lead', 'principal']),
  minYearsExperience: z.number().min(0, 'Minimum years of experience cannot be negative'),
  maxYearsExperience: z.number().min(0, 'Maximum years of experience cannot be negative').optional(),
  location: z.string().trim().min(2, 'Location is required'),
  remote: z.boolean(),
  hardRequirements: z.array(z.string().trim().min(1)),
  employmentType: z.enum(EMPLOYMENT_TYPES).optional(),
  educationMinimum: z.enum(EDUCATION_LEVELS).optional(),
};

const experienceRangeCheck = (data: { minYearsExperience?: number; maxYearsExperience?: number }) =>
  data.maxYearsExperience === undefined ||
  data.minYearsExperience === undefined ||
  data.maxYearsExperience >= data.minYearsExperience;

const experienceRangeIssue = {
  message: 'Maximum years of experience cannot be lower than the minimum',
  path: ['maxYearsExperience'],
};

// New jobs always start as drafts; `status` is not accepted on create.
export const createJobDto = z
  .object({
    ...jobFields,
    niceToHaveSkills: jobFields.niceToHaveSkills.default([]),
    remote: jobFields.remote.default(false),
    hardRequirements: jobFields.hardRequirements.default([]),
  })
  .refine(experienceRangeCheck, experienceRangeIssue);

export const updateJobDto = z
  .object({
    ...jobFields,
    status: z.enum(JOB_STATUSES),
  })
  .partial()
  .refine(experienceRangeCheck, experienceRangeIssue);

export type JobStatus = (typeof JOB_STATUSES)[number];
export type CreateJobDto = z.infer<typeof createJobDto>;
export type UpdateJobDto = z.infer<typeof updateJobDto>;
