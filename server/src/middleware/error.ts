import { Request, Response, NextFunction } from 'express';
import mongoose from 'mongoose';
import multer from 'multer';
import { ZodError } from 'zod';

export class AppError extends Error {
  constructor(public message: string, public statusCode: number = 500) {
    super(message);
    this.name = 'AppError';
  }
}

const GENERIC_SERVER_ERROR = 'Something went wrong on our side. Please try again.';

const MULTER_MESSAGES: Partial<Record<multer.ErrorCode, { status: number; message: string }>> = {
  LIMIT_FILE_SIZE: { status: 413, message: 'File is too large. The maximum size is 10MB per file.' },
  LIMIT_FILE_COUNT: { status: 400, message: 'Too many files. You can upload up to 50 files at once.' },
  LIMIT_UNEXPECTED_FILE: { status: 400, message: 'Unexpected file field in upload.' },
  LIMIT_PART_COUNT: { status: 400, message: 'Upload has too many parts.' },
  LIMIT_FIELD_COUNT: { status: 400, message: 'Upload has too many fields.' },
};

type HttpLikeError = Error & { status?: unknown; statusCode?: unknown; type?: unknown; code?: unknown };

/**
 * Translates a thrown error into a safe HTTP status + client-facing message.
 * Never exposes internal messages for 5xx errors.
 */
export function toHttpError(err: unknown): { status: number; message: string } {
  if (err instanceof AppError) {
    if (err.statusCode >= 500) {
      return { status: err.statusCode, message: GENERIC_SERVER_ERROR };
    }
    return { status: err.statusCode, message: err.message };
  }

  if (err instanceof multer.MulterError) {
    return MULTER_MESSAGES[err.code] ?? { status: 400, message: 'The upload could not be processed.' };
  }

  if (err instanceof mongoose.Error.CastError) {
    return { status: 400, message: 'One of the provided identifiers is invalid.' };
  }

  if (err instanceof mongoose.Error.ValidationError) {
    return { status: 422, message: 'Some of the provided values are invalid.' };
  }

  if (err instanceof ZodError) {
    return { status: 422, message: err.issues.map((issue) => issue.message).join(', ') };
  }

  const httpErr = err as HttpLikeError;

  if (httpErr && (httpErr.code === 11000 || httpErr.code === '11000')) {
    return { status: 409, message: 'A record with these details already exists.' };
  }

  // body-parser / http-errors style errors (malformed JSON, payload too large, ...)
  const status = typeof httpErr?.status === 'number'
    ? httpErr.status
    : typeof httpErr?.statusCode === 'number'
      ? httpErr.statusCode
      : undefined;

  if (status && status >= 400 && status < 500) {
    if (httpErr.type === 'entity.parse.failed') {
      return { status: 400, message: 'Request body is not valid JSON.' };
    }
    if (httpErr.type === 'entity.too.large') {
      return { status: 413, message: 'Request body is too large.' };
    }
    return { status, message: 'The request could not be processed.' };
  }

  return { status: 500, message: GENERIC_SERVER_ERROR };
}

export function errorHandler(
  err: Error,
  _req: Request,
  res: Response,
  next: NextFunction
) {
  if (res.headersSent) {
    return next(err);
  }

  const { status, message } = toHttpError(err);

  if (status >= 500) {
    console.error('[Unhandled Error]', err);
  }

  res.status(status).json({
    success: false,
    error: message,
  });
}

/** Message safe to store/show for a failure that happened outside a request (background jobs, per-file results). */
export function toSafeMessage(err: unknown, fallback: string): string {
  if (err instanceof AppError && err.statusCode < 500) return err.message;
  return fallback;
}
