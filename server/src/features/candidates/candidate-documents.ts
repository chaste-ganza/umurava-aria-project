import fs from 'fs';
import fsPromises from 'fs/promises';
import os from 'os';
import path from 'path';
import type { CandidateSourceDocument } from './candidates.types';

const TEMP_UPLOAD_DIR = path.join(os.tmpdir(), 'aria-uploads');
const PERSISTED_DOCUMENTS_DIR = path.resolve(process.cwd(), 'uploads', 'candidate-documents');

fs.mkdirSync(TEMP_UPLOAD_DIR, { recursive: true });
fs.mkdirSync(PERSISTED_DOCUMENTS_DIR, { recursive: true });

export function getTemporaryUploadDir() {
  return TEMP_UPLOAD_DIR;
}

export function getPersistedDocumentsDir() {
  return PERSISTED_DOCUMENTS_DIR;
}

/**
 * Moves a file, falling back to copy + delete when source and target are on different
 * devices (EXDEV: e.g. OS temp dir on C: and the app on D:, or a mounted Docker volume).
 */
async function moveFile(sourcePath: string, targetPath: string) {
  try {
    await fsPromises.rename(sourcePath, targetPath);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'EXDEV') throw error;
    await fsPromises.copyFile(sourcePath, targetPath);
    await fsPromises.unlink(sourcePath).catch(() => undefined);
  }
}

export async function persistUploadedDocument(file: Express.Multer.File): Promise<CandidateSourceDocument> {
  const targetPath = path.join(PERSISTED_DOCUMENTS_DIR, path.basename(file.path));

  await moveFile(file.path, targetPath);

  return {
    originalName: file.originalname,
    storedName: path.basename(targetPath),
    mimeType: file.mimetype,
    extension: path.extname(file.originalname).toLowerCase(),
    path: targetPath,
    size: file.size,
  };
}

export async function deleteStoredDocument(filePath?: string) {
  if (!filePath) return;

  try {
    await fsPromises.unlink(filePath);
  } catch {
    // Ignore cleanup failures for already-removed files.
  }
}

export async function storedDocumentExists(filePath: string) {
  try {
    await fsPromises.access(filePath, fs.constants.R_OK);
    return true;
  } catch {
    return false;
  }
}

/** Content-Disposition value that is safe for any original file name (quotes, non-ASCII, ...). */
export function buildContentDisposition(originalName: string, disposition: 'inline' | 'attachment' = 'inline') {
  const name = path.basename(originalName || 'document').replace(/[\r\n]/g, '') || 'document';
  const asciiFallback = name.replace(/[^\x20-\x7e]/g, '_').replace(/["\\]/g, '_');
  const encoded = encodeURIComponent(name).replace(/['()*]/g, (char) => `%${char.charCodeAt(0).toString(16).toUpperCase()}`);
  return `${disposition}; filename="${asciiFallback}"; filename*=UTF-8''${encoded}`;
}
