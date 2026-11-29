import { Document, Types } from 'mongoose';

export interface IJob extends Document {
  title: string;
  department?: string;
  description: string;
  requiredSkills: string[];
  niceToHaveSkills: string[];
  experienceLevel: 'junior' | 'mid' | 'senior' | 'lead' | 'principal';
  minYearsExperience: number;
  maxYearsExperience?: number;
  location: string;
  remote: boolean;
  hardRequirements: string[];
  employmentType?: 'Full-time' | 'Part time' | 'Contract';
  educationMinimum?: 'High school' | 'Diploma' | 'Bachelors' | 'Masters' | 'PhD';
  status: 'draft' | 'active' | 'closed';
  createdBy: Types.ObjectId;
  createdAt: Date;
  updatedAt: Date;
}
