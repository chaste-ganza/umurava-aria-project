import multer from 'multer';
import fs from 'fs';
import path from 'path';
import { randomUUID } from 'crypto';
import { AppError } from './error';
import { getTemporaryUploadDir } from '../features/candidates/candidate-documents';

/**
 * Accepted files per upload field. The extension decides how a file is parsed, because the
 * MIME type is whatever the browser guesses: Windows commonly sends .csv as
 * "application/vnd.ms-excel", and some systems send "text/plain" or "application/octet-stream".
 */
const FIELD_RULES: Record<string, { extensions: Set<string>; mimeTypes: Set<string>; message: string }> = {
  resumes: {
    extensions: new Set(['.pdf']),
    mimeTypes: new Set(['application/pdf', 'application/x-pdf', 'application/octet-stream']),
    message: 'Only PDF resumes (.pdf) are supported.',
  },
  file: {
    extensions: new Set(['.csv', '.xlsx']),
    mimeTypes: new Set([
      'text/csv',
      'application/csv',
      'text/plain',
      'text/x-csv',
      'application/vnd.ms-excel',
      'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
      'application/octet-stream',
    ]),
    message: 'Only .csv or .xlsx files are supported. Save older .xls files as .xlsx first.',
  },
};

const UPLOAD_DIR = getTemporaryUploadDir();

fs.mkdirSync(UPLOAD_DIR, { recursive: true });

export const upload = multer({
  // Decode multipart file names as UTF-8 (default latin1 garbles accented names).
  defParamCharset: 'utf8',
  storage: multer.diskStorage({
    destination: (_req, _file, cb) => {
      cb(null, UPLOAD_DIR);
    },
    filename: (_req, file, cb) => {
      const extension = path.extname(file.originalname).toLowerCase();
      const baseName = path
        .basename(file.originalname, extension)
        .replace(/[^a-z0-9-_]+/gi, '-')
        .replace(/-+/g, '-')
        .replace(/^-|-$/g, '')
        .toLowerCase()
        .slice(0, 80) || 'upload';
      // The random part keeps names unique across files, requests and users.
      cb(null, `${Date.now()}-${randomUUID()}-${baseName}${extension}`);
    },
  }),
  limits: {
    fileSize: 10 * 1024 * 1024,
    files: 50,
  },
  fileFilter: (_req, file, cb) => {
    const rules = FIELD_RULES[file.fieldname];
    if (!rules) {
      cb(new AppError('Unexpected file field in upload.', 400));
      return;
    }

    const extension = path.extname(file.originalname).toLowerCase();
    const mimeType = (file.mimetype || '').toLowerCase();

    if (rules.extensions.has(extension) && (!mimeType || rules.mimeTypes.has(mimeType))) {
      cb(null, true);
    } else {
      cb(new AppError(rules.message, 400));
    }
  },
});
