import { link, mkdir, open, unlink } from 'node:fs/promises';
import { resolve } from 'node:path';
import { HttpError } from './http-error';

export const MAX_LOCAL_BACKUP_BYTES = 256 * 1024 * 1024;

export async function saveLocalBackup(request: Request, dataDir: string) {
  if (request.headers.get('content-type')?.split(';')[0] !== 'application/json')
    throw new HttpError(415, 'Передайте JSON-архив резервной копии.');
  if (Number(request.headers.get('content-length')) > MAX_LOCAL_BACKUP_BYTES)
    throw new HttpError(413, 'Архив превышает 256 МиБ.');
  if (!request.body) throw new HttpError(400, 'Архив пуст.');

  const directory = resolve(dataDir, 'backups');
  await mkdir(directory, { recursive: true, mode: 0o700 });
  const stamp = new Date().toISOString().replace(/[:.]/g, '-');
  const path = resolve(
    directory,
    `terminal-backup-${stamp}-${crypto.randomUUID()}.json`,
  );
  const temporaryPath = `${path}.partial`;
  const file = await open(temporaryPath, 'wx', 0o600);
  const reader = request.body.getReader();
  let bytes = 0;
  let complete = false;
  let fileOpen = true;
  try {
    try {
      while (true) {
        request.signal.throwIfAborted();
        const chunk = await reader.read();
        if (chunk.done) {
          complete = true;
          break;
        }
        bytes += chunk.value.byteLength;
        if (bytes > MAX_LOCAL_BACKUP_BYTES)
          throw new HttpError(413, 'Архив превышает 256 МиБ.');
        await file.writeFile(chunk.value);
      }
    } finally {
      try {
        if (!complete) await reader.cancel();
      } catch {
        // Preserve the read/write failure if cancellation of a failed body also rejects.
      }
      // This one-shot Request body is never reused. Bun 1.3's buffered HTTP
      // reader throws inside releaseLock(), including after a completed read.
    }
    if (!bytes) throw new HttpError(400, 'Архив пуст.');
    request.signal.throwIfAborted();
    await file.sync();
    await file.close();
    fileOpen = false;
    // A hard link publishes the complete file atomically and never overwrites an existing copy.
    await link(temporaryPath, path);
    return { path, bytes };
  } finally {
    try {
      if (fileOpen) await file.close();
    } finally {
      try {
        await unlink(temporaryPath);
      } catch (cause) {
        // Preserve the upload failure, or success of an already published archive.
        console.warn(
          JSON.stringify({
            level: 'warn',
            event: 'backup_temporary_cleanup_failed',
            error: cause instanceof Error ? cause.name : 'UnknownError',
          }),
        );
      }
    }
  }
}
