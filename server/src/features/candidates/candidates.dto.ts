import { z } from 'zod';

// Only http(s) links are accepted (zod's z.url() alone also accepts javascript:/data: URLs).
const httpUrl = z.url({ protocol: /^https?$/, error: 'Links must be valid http(s) URLs' });

// Forms often send "" for an empty optional link: treat it as "not provided".
const optionalHttpUrl = z.preprocess(
  (value) => (typeof value === 'string' && value.trim() === '' ? undefined : value),
  httpUrl.optional(),
);

const SOCIAL_LINK_KEY_PATTERN = /^[a-zA-Z][a-zA-Z0-9_-]{0,39}$/;

const skillDto = z.object({
  name:              z.string().min(1),
  level:             z.enum(['Beginner', 'Intermediate', 'Advanced', 'Expert']),
  yearsOfExperience: z.number().min(0),
});

const languageDto = z.object({
  name:        z.string().min(1),
  proficiency: z.enum(['Basic', 'Conversational', 'Fluent', 'Native']),
});

const experienceDto = z.object({
  company:      z.string().min(1),
  role:         z.string().min(1),
  startDate:    z.string().min(1),
  endDate:      z.string().optional(),
  description:  z.string().min(1),
  technologies: z.array(z.string()).default([]),
  isCurrent:    z.boolean().default(false),
});

const educationDto = z.object({
  institution:  z.string().min(1),
  degree:       z.string().min(1),
  fieldOfStudy: z.string().min(1),
  startYear:    z.number(),
  endYear:      z.number().optional(),
});

const certificationDto = z.object({
  name:      z.string().min(1),
  issuer:    z.string().min(1),
  issueDate: z.string().min(1),
});

const projectDto = z.object({
  name:         z.string().min(1),
  description:  z.string().min(1),
  technologies: z.array(z.string()).default([]),
  role:         z.string().min(1),
  link:         optionalHttpUrl,
  startDate:    z.string().min(1),
  endDate:      z.string().optional(),
});

const availabilityDto = z.object({
  status:    z.enum(['Available', 'Open to Opportunities', 'Not Available']),
  type:      z.enum(['Full-time', 'Part-time', 'Contract']),
  startDate: z.string().optional(),
});

const socialLinksDto = z
  .object({
    linkedin:  optionalHttpUrl,
    github:    optionalHttpUrl,
    portfolio: optionalHttpUrl,
  })
  .catchall(optionalHttpUrl)
  .superRefine((links, ctx) => {
    for (const key of Object.keys(links)) {
      // Keys become Mongo Map keys: no dots, no leading "$", no odd characters.
      if (!SOCIAL_LINK_KEY_PATTERN.test(key)) {
        ctx.addIssue({
          code: 'custom',
          message: `Invalid social link name "${key.slice(0, 40)}"`,
          path: [key],
        });
      }
    }
  });

// Field shapes WITHOUT top-level defaults. Zod v4 still applies `.default()` inside `.partial()`,
// so building the update DTO from defaulted fields would wipe every omitted array on PATCH.
const candidateFields = {
  firstName:      z.string().trim().min(1, 'First name is required'),
  lastName:       z.string().trim().min(1, 'Last name is required'),
  email:          z.email('Invalid email address'),
  headline:       z.string().trim().min(1, 'Headline is required'),
  bio:            z.string().optional(),
  location:       z.string().trim().min(1, 'Location is required'),
  skills:         z.array(skillDto),
  languages:      z.array(languageDto),
  experience:     z.array(experienceDto),
  education:      z.array(educationDto),
  certifications: z.array(certificationDto),
  projects:       z.array(projectDto),
  availability:   availabilityDto,
  socialLinks:    socialLinksDto.optional(),
};

export const ingestCandidateDto = z.object({
  ...candidateFields,
  skills:         candidateFields.skills.default([]),
  languages:      candidateFields.languages.default([]),
  experience:     candidateFields.experience.default([]),
  education:      candidateFields.education.default([]),
  certifications: candidateFields.certifications.default([]),
  projects:       candidateFields.projects.default([]),
});

export const createCandidateDto = ingestCandidateDto.superRefine((data, ctx) => {
  if (data.skills.length === 0) {
    ctx.addIssue({
      code: 'custom',
      message: 'At least one skill is required',
      path: ['skills'],
    });
  }

  if (data.experience.length === 0) {
    ctx.addIssue({
      code: 'custom',
      message: 'At least one experience entry is required',
      path: ['experience'],
    });
  }

  if (data.education.length === 0) {
    ctx.addIssue({
      code: 'custom',
      message: 'At least one education entry is required',
      path: ['education'],
    });
  }

  if (data.projects.length === 0) {
    ctx.addIssue({
      code: 'custom',
      message: 'At least one project is required',
      path: ['projects'],
    });
  }
});

export const updateCandidateDto = z.object(candidateFields).partial();

export type CreateCandidateDto = z.infer<typeof createCandidateDto>;
export type UpdateCandidateDto = z.infer<typeof updateCandidateDto>;
export type IngestCandidateDto = z.infer<typeof ingestCandidateDto>;
