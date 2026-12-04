import { Database } from 'bun:sqlite';
import { stat } from 'node:fs/promises';
import { join, resolve } from 'node:path';
import {
  parseCsvCandle,
  validateCsvHeader,
} from '../../src/domain/csv-validation';
import type { Candle, Instrument } from '../../src/domain/market';
import { defaultPointSize } from '../../src/domain/price-precision';
import { readCsvSource } from '../data/csv-source';
import { ownerEmail } from './auth';
import { MARKET_CHUNK_ROWS, type MarketImportState } from './market-store';

const REQUEST_TIMEOUT_MS = 60_000;

interface LocalInstrument
  extends Omit<Instrument, 'pointSize' | 'pricePrecision'> {
  pointSize: number | null;
  pricePrecision: number | null;
  sourcePath: string;
  sourceSize: number;
  sourceModifiedAt: number;
  drawings: string | null;
}

export interface LocalMarketMigrationOptions {
  cloudUrl: string;
  password: string;
  dataDir?: string;
  onProgress?: (message: string) => void;
}

export interface LocalMarketMigrationResult {
  imported: number;
  skipped: number;
  rows: number;
}

function readLocalInstruments(dataDir: string): LocalInstrument[] {
  let database: Database;
  try {
    database = new Database(join(dataDir, 'market.sqlite'), {
      readonly: true,
      strict: true,
    });
  } catch {
    throw new Error(
      'Не удалось прочитать market.sqlite. Проверьте LOCAL_MARKET_DATA_DIR; локальная база не изменялась.',
    );
  }
  try {
    const columns = new Set(
      database
        .query<{ name: string }, []>('PRAGMA table_info(instruments)')
        .all()
        .map((column) => column.name),
    );
    // Only these fixed projections vary for databases created before point settings existed.
    const pointSize = columns.has('pointSize') ? 'i.pointSize' : 'NULL';
    const precision = columns.has('pricePrecision')
      ? 'i.pricePrecision'
      : 'NULL';
    return database
      .query<LocalInstrument, []>(`
      SELECT i.id,i.ticker,i.datasetId,i.fileName,i.fileSize,i.rowCount,i.firstTime,i.lastTime,i.createdAt,
        ${pointSize} AS pointSize,${precision} AS pricePrecision,
        d.sourcePath,d.sourceSize,d.sourceModifiedAt,drawings.json AS drawings
      FROM instruments i JOIN datasets d ON d.id=i.datasetId
      LEFT JOIN drawings ON drawings.instrumentId=i.id ORDER BY i.createdAt,i.id
    `)
      .all();
  } finally {
    database.close();
  }
}

function cloudOrigin(value: string): string {
  let url: URL;
  try {
    url = new URL(value);
  } catch {
    throw new Error('Укажите CLOUD_URL — адрес развёрнутого приложения.');
  }
  if (
    (url.protocol !== 'https:' &&
      !(
        url.protocol === 'http:' &&
        ['127.0.0.1', 'localhost', '[::1]'].includes(url.hostname)
      )) ||
    url.username ||
    url.password ||
    url.pathname !== '/' ||
    url.search ||
    url.hash
  )
    throw new Error(
      'CLOUD_URL должен быть HTTPS-адресом приложения без пути, параметров и пароля; HTTP разрешён только для localhost.',
    );
  return url.origin;
}

async function assertSourceUnchanged(
  instrument: LocalInstrument,
): Promise<void> {
  let current: Awaited<ReturnType<typeof stat>>;
  try {
    current = await stat(instrument.sourcePath);
  } catch {
    throw new Error(
      `CSV «${instrument.fileName}» недоступен. Восстановите исходный файл и повторите перенос.`,
    );
  }
  if (
    !current.isFile() ||
    current.size !== instrument.sourceSize ||
    current.mtimeMs !== instrument.sourceModifiedAt
  )
    throw new Error(
      `CSV «${instrument.fileName}» изменён после локального импорта. Сначала обновите инструмент в локальном приложении.`,
    );
}

/** Copies market data through the authenticated cloud API; the local SQLite is read-only. */
export async function migrateLocalMarket(
  options: LocalMarketMigrationOptions,
): Promise<LocalMarketMigrationResult> {
  const origin = cloudOrigin(options.cloudUrl);
  if (!options.password)
    throw new Error(
      'Укажите INITIAL_OWNER_PASSWORD для входа в облачное приложение.',
    );
  const instruments = readLocalInstruments(
    resolve(options.dataDir ?? join(import.meta.dir, '../../.data')),
  );
  const progress = options.onProgress ?? console.log;
  const result: LocalMarketMigrationResult = {
    imported: 0,
    skipped: 0,
    rows: 0,
  };
  if (!instruments.length) {
    progress('В локальной базе нет инструментов для переноса.');
    return result;
  }
  let cookie = '';

  async function request(
    method: string,
    path: string,
    value?: unknown,
  ): Promise<Response> {
    const body = value === undefined ? undefined : JSON.stringify(value);
    for (let attempt = 0; attempt < 3; attempt++) {
      let response: Response;
      try {
        response = await fetch(`${origin}${path}`, {
          method,
          redirect: 'manual',
          signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
          headers: {
            Origin: origin,
            'X-Terminal-Client': 'web',
            ...(cookie ? { Cookie: cookie } : {}),
            ...(body === undefined
              ? {}
              : { 'Content-Type': 'application/json' }),
          },
          body,
        });
      } catch {
        if (attempt === 2)
          throw new Error(
            'Нет связи с облачным API. Повторите команду: уже принятые порции сохранятся.',
          );
        await Bun.sleep(250 * 2 ** attempt);
        continue;
      }
      if (response.ok) return response;
      const error = (await response.json().catch(() => null)) as {
        message?: unknown;
      } | null;
      const message =
        typeof error?.message === 'string'
          ? error.message
          : `Облачный API вернул HTTP ${response.status}. Проверьте CLOUD_URL и доступ к приложению.`;
      if ((response.status === 429 || response.status >= 500) && attempt < 2) {
        await Bun.sleep(250 * 2 ** attempt);
        continue;
      }
      throw new Error(
        `${message} Локальные данные не изменялись; после исправления повторите команду.`,
      );
    }
    throw new Error('Не удалось завершить запрос к облачному API.');
  }

  async function json<T>(
    method: string,
    path: string,
    value?: unknown,
  ): Promise<T> {
    const response = await request(method, path, value);
    try {
      return (await response.json()) as T;
    } catch {
      throw new Error(
        'Облачный API вернул неожиданный ответ. Проверьте CLOUD_URL — нужен адрес приложения, а не панели Vercel.',
      );
    }
  }

  const login = await request('POST', '/api/auth/sign-in/email', {
    email: ownerEmail,
    password: options.password,
  });
  cookie = login.headers
    .getSetCookie()
    .map((value) => value.split(';', 1)[0])
    .join('; ');
  if (!cookie)
    throw new Error(
      'Вход не создал сессию. Проверьте INITIAL_OWNER_PASSWORD и адрес облачного приложения.',
    );
  const remote = new Map(
    (await json<Instrument[]>('GET', '/api/instruments')).map((instrument) => [
      instrument.id,
      instrument,
    ]),
  );

  async function transferDrawings(instrument: LocalInstrument): Promise<void> {
    if (instrument.drawings === null) return;
    const route = `/api/drawings/${encodeURIComponent(instrument.id)}`;
    const saved = await json<{ json?: string }>('GET', route);
    if (saved.json === instrument.drawings) return;
    if (saved.json && saved.json !== '[]')
      throw new Error(
        `Рисунки «${instrument.ticker}» в облаке отличаются от локальных. Они не перезаписаны; сохраните обе версии перед повторным переносом.`,
      );
    await request('PUT', route, { json: instrument.drawings });
  }

  for (const instrument of instruments) {
    const existing = remote.get(instrument.id);
    if (existing) {
      if (
        existing.datasetId !== instrument.datasetId ||
        existing.rowCount !== instrument.rowCount ||
        existing.firstTime !== instrument.firstTime ||
        existing.lastTime !== instrument.lastTime ||
        existing.fileSize !== instrument.fileSize
      )
        throw new Error(
          `У «${instrument.ticker}» с тем же идентификатором уже есть другая история в облаке. Перенос остановлен без её замены.`,
        );
      await transferDrawings(instrument);
      result.skipped++;
      progress(
        `${instrument.ticker}: уже перенесён, повторная загрузка пропущена.`,
      );
      continue;
    }
    await assertSourceUnchanged(instrument);
    const job = await json<MarketImportState>('POST', '/api/imports', {
      id: instrument.id,
      datasetId: instrument.datasetId,
      ticker: instrument.ticker,
      fileName: instrument.fileName,
      fileSize: instrument.fileSize,
      pointSize:
        instrument.pointSize ??
        defaultPointSize(instrument.pricePrecision ?? 3),
      createdAt: instrument.createdAt,
    });
    if (
      job.id !== instrument.datasetId ||
      !Number.isSafeInteger(job.sequence) ||
      job.sequence < 0
    )
      throw new Error('Облачный API вернул некорректное состояние импорта.');
    progress(
      `${instrument.ticker}: ${job.sequence ? `продолжаем с порции ${job.sequence}` : 'начинаем перенос'} (${instrument.rowCount.toLocaleString('ru-RU')} строк).`,
    );
    let sequence = 0;
    let rows = 0;
    let firstTime: number | undefined;
    let previousTime: number | undefined;
    let headerRead = false;
    let batch: Candle[] = [];
    let lastPercent = -5;

    async function sendBatch() {
      if (!batch.length) return;
      if (sequence >= job.sequence) {
        const accepted = await json<MarketImportState>(
          'POST',
          `/api/imports/${encodeURIComponent(job.id)}/chunks`,
          { sequence, candles: batch },
        );
        if (
          accepted.id !== job.id ||
          !Number.isSafeInteger(accepted.sequence) ||
          accepted.sequence < sequence + 1
        )
          throw new Error(
            'Облачный API не подтвердил сохранение порции. Повторите команду.',
          );
      }
      sequence++;
      batch = [];
      const percent = Math.min(
        99,
        Math.floor((rows / instrument.rowCount) * 100),
      );
      if (percent >= lastPercent + 5) {
        progress(
          `${instrument.ticker}: ${percent}% (${rows.toLocaleString('ru-RU')} строк).`,
        );
        lastPercent = percent;
      }
    }

    for await (const chunk of readCsvSource(instrument.sourcePath)) {
      for (const record of chunk.records) {
        if (!headerRead) {
          validateCsvHeader(record.values);
          headerRead = true;
          continue;
        }
        const candle = parseCsvCandle(record.values, rows + 2, previousTime);
        previousTime = candle.time;
        firstTime ??= candle.time;
        rows++;
        batch.push(candle);
        if (batch.length === MARKET_CHUNK_ROWS) await sendBatch();
      }
    }
    await sendBatch();
    await assertSourceUnchanged(instrument);
    if (
      rows !== instrument.rowCount ||
      firstTime !== instrument.firstTime ||
      previousTime !== instrument.lastTime ||
      sequence < job.sequence
    )
      throw new Error(
        `Данные CSV «${instrument.fileName}» не совпадают с локальным индексом. Импорт не опубликован; локальные данные сохранены.`,
      );
    const saved = await json<Instrument>(
      'POST',
      `/api/imports/${encodeURIComponent(job.id)}/complete`,
    );
    if (
      saved.id !== instrument.id ||
      saved.datasetId !== instrument.datasetId ||
      saved.rowCount !== rows
    )
      throw new Error(
        'Облачный API вернул другую историю инструмента. Проверьте результат перед повторным переносом.',
      );
    await transferDrawings(instrument);
    remote.set(saved.id, saved);
    result.imported++;
    result.rows += rows;
    progress(
      `${instrument.ticker}: перенос завершён, ${rows.toLocaleString('ru-RU')} строк.`,
    );
  }
  return result;
}

if (import.meta.main) {
  try {
    const result = await migrateLocalMarket({
      cloudUrl: process.env.CLOUD_URL ?? '',
      password: process.env.INITIAL_OWNER_PASSWORD ?? '',
      dataDir: process.env.LOCAL_MARKET_DATA_DIR,
    });
    console.log(
      `Готово: перенесено инструментов ${result.imported}, уже было в облаке ${result.skipped}. Локальная база и CSV сохранены.`,
    );
  } catch (cause) {
    console.error(
      cause instanceof Error
        ? cause.message
        : 'Перенос остановлен. Повторите команду после исправления ошибки.',
    );
    process.exitCode = 1;
  }
}
