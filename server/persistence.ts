import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';

/**
 * Persist a complete database snapshot without exposing a partially-written file.
 * The temporary file is created beside the destination so rename stays on the
 * same filesystem and is atomic on supported filesystems.
 */
export function writeDatabaseAtomically(filePath: string, contents: string, onFailure?: () => void): void {
  const directory = path.dirname(filePath);
  fs.mkdirSync(directory, { recursive: true, mode: 0o700 });

  const tempPath = path.join(
    directory,
    `.${path.basename(filePath)}.${process.pid}.${crypto.randomBytes(8).toString('hex')}.tmp`
  );
  let fileDescriptor: number | undefined;

  try {
    fileDescriptor = fs.openSync(tempPath, 'wx', 0o600);
    fs.writeFileSync(fileDescriptor, contents, 'utf-8');
    fs.fsyncSync(fileDescriptor);
    fs.closeSync(fileDescriptor);
    fileDescriptor = undefined;

    fs.renameSync(tempPath, filePath);
  } catch (error) {
    if (fileDescriptor !== undefined) {
      try { fs.closeSync(fileDescriptor); } catch { /* Preserve the original error. */ }
    }
    try { fs.unlinkSync(tempPath); } catch { /* The temp file may not have been created or renamed. */ }
    try { onFailure?.(); } catch { /* Preserve the original persistence error. */ }
    throw error;
  }
}
