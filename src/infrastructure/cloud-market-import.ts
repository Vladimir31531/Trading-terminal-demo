import Papa from 'papaparse';
import {
  normalizeTicker,
  parseCsvCandle,
  validateCsvFile,
  validateCsvHeader,
} from '../domain/csv-validation';
import type {
  Candle,
  ImportInput,
  ImportProgress,
  Instrument,
} from '../domain/market';
import { apiRequest } from './cloud-api';

const FILE_CHUNK_BYTES = 512 * 1024;
const UPLOAD_BATCH_ROWS = 4096;

/** Papa reads a bounded File slice, then pauses until that slice has been saved. */
export async function importCloudMarket(
  input: ImportInput,
  onProgress: (progress: ImportProgress) => void,
  signal?: AbortSignal,
): Promise<Instrument> {
  const file = input.file;
  if (!file) throw new Error('Выберите CSV с компьютера.');
  validateCsvFile(file);
  const fileSize = file.size;
  signal?.throwIfAborted();
  const beginResponse = await apiRequest('/api/imports', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({
      ticker: normalizeTicker(input.ticker),
      fileName: file.name,
      fileSize: file.size,
      pointSize: input.pointSize,
      instrumentId: input.instrumentId,
    }),
    signal,
  });
  const job = (await beginResponse.json()) as { id: string; sequence: number };
  let sequence = job.sequence;
  let rowNumber = 0;
  let rows = 0;
  let previousTime: number | undefined;

  try {
    await new Promise<void>((resolve, reject) => {
      let parser: Papa.Parser | undefined;
      let settled = false;
      const cleanup = () => signal?.removeEventListener('abort', abort);
      const fail = (cause: unknown) => {
        if (settled) return;
        settled = true;
        cleanup();
        parser?.abort();
        reject(cause);
      };
      const abort = () =>
        fail(
          signal?.reason ?? new DOMException('Импорт отменён.', 'AbortError'),
        );

      async function saveChunk(result: Papa.ParseResult<string[]>) {
        if (result.errors.length)
          throw new Error(`Некорректный CSV: ${result.errors[0].message}`);
        const candles: Candle[] = [];
        for (const row of result.data) {
          rowNumber++;
          if (rowNumber === 1) {
            validateCsvHeader(row);
            continue;
          }
          const candle = parseCsvCandle(row, rowNumber, previousTime);
          previousTime = candle.time;
          candles.push(candle);
        }
        for (
          let offset = 0;
          offset < candles.length;
          offset += UPLOAD_BATCH_ROWS
        ) {
          signal?.throwIfAborted();
          const batch = candles.slice(offset, offset + UPLOAD_BATCH_ROWS);
          await apiRequest(
            `/api/imports/${encodeURIComponent(job.id)}/chunks`,
            {
              method: 'POST',
              headers: { 'Content-Type': 'application/json' },
              body: JSON.stringify({ sequence, candles: batch }),
              signal,
            },
          );
          sequence++;
          rows += batch.length;
        }
        onProgress({
          phase: 'reading',
          percent: Math.min(99, (result.meta.cursor / fileSize) * 100),
          rows,
        });
      }

      signal?.addEventListener('abort', abort, { once: true });
      if (signal?.aborted) {
        abort();
        return;
      }
      try {
        Papa.parse<string[]>(file, {
          delimiter: ',',
          skipEmptyLines: true,
          chunkSize: FILE_CHUNK_BYTES,
          chunk(result, currentParser) {
            parser = currentParser;
            currentParser.pause();
            void saveChunk(result).then(() => {
              if (!settled) currentParser.resume();
            }, fail);
          },
          complete() {
            if (settled) return;
            if (!rows) {
              fail(new Error('CSV не содержит свечей.'));
              return;
            }
            settled = true;
            cleanup();
            resolve();
          },
          error: fail,
        });
      } catch (cause) {
        fail(cause);
      }
    });
    signal?.throwIfAborted();
    onProgress({ phase: 'saving', percent: 99, rows });
    const response = await apiRequest(
      `/api/imports/${encodeURIComponent(job.id)}/complete`,
      {
        method: 'POST',
        signal,
      },
    );
    const instrument = (await response.json()) as Instrument;
    onProgress({ phase: 'saving', percent: 100, rows });
    return instrument;
  } catch (cause) {
    try {
      await apiRequest(`/api/imports/${encodeURIComponent(job.id)}`, {
        method: 'DELETE',
      });
    } catch (cleanupError) {
      console.warn('Не удалось удалить незавершённый импорт.', cleanupError);
    }
    throw cause;
  }
}
