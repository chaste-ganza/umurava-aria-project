import mongoose from 'mongoose';
import { AppError } from '../middleware/error';

/**
 * Validates a route/body identifier and returns it as an ObjectId.
 * Throws a 400 AppError (instead of letting Mongoose throw a CastError -> 500).
 */
export function parseObjectId(value: unknown, label = 'ID'): mongoose.Types.ObjectId {
  if (typeof value !== 'string' || !mongoose.Types.ObjectId.isValid(value)) {
    throw new AppError(`${label} is invalid`, 400);
  }
  return new mongoose.Types.ObjectId(value);
}
