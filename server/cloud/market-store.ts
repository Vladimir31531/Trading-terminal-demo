import { createHash } from 'node:crypto';
import { gunzipSync, gzipSync } from 'node:zlib';
import type { SQL } from 'bun';
import { CandleAggregator, candleStart } from '../../src/domain/aggregation';
import {
  normalizeTicker,
  validateCsvFile,
} from '../../src/domain/csv-validation';
import {
  type Candle,
  type HistoryPage,
  type Instrument,
  TIMEFRAMES,
  type Timeframe,
} from '../../src/domain/market';
import { pricePrecision } from '../../src/domain/price-precision';
import { HttpError } from '../http-error';

export const MARKET_CHUNK_ROWS = 8192;
const MAX_PAGE_SIZE = 5000;

export interface BeginMarketImport {
  ticker: string;
  fileName: string;
  fileSize: number;
  pointSize: number;
  instrumentId?: string;
  /** Supplied only while transferring existing instrument/dataset identifiers. */
  id?: string;
  datasetId?: string;
  createdAt?: number;
}

export interface MarketImportState {
  id: string;
  datasetId: string;
  instrumentId: string;
  /** Next chunk sequence, so an interrupted append can safely be retried. */
  sequence: number;
  rows: number;
}

interface Dataset {
  id: string;
  instrument_id: string;
  expected_dataset_id: string | null;
  ticker: string;
  file_name: string;
  file_size: number;
  point_size: number;
  created_at: number;
  status: 'uploading' | 'ready';
  next_sequence: number;
  row_count: number;
  first_time: number | null;
  last_time: number | null;
  price_precision: number;
}

/** The same validation applies to browser batches and the one-time disk import. */
export function validateMarketChunk(
  candles: readonly Candle[],
  previousTime?: number,
): void {
  if (
    !Array.isArray(candles) ||
    !candles.length ||
    candles.length > MARKET_CHUNK_ROWS
  )
    throw new HttpError(
      400,
      `В порции должно быть от 1 до ${MARKET_CHUNK_ROWS} свечей.`,
    );
  let previous = previousTime;
  for (const candle of candles) {
    if (
      !candle ||
      ![candle.time, candle.open, candle.high, candle.low, candle.close].every(
        (value) => typeof value === 'number' && Number.isFinite(value),
      ) ||
      !Number.isFinite(new Date(candle.time * 1000).getTime()) ||
      (previous !== undefined && candle.time <= previous)
    )
      throw new HttpError(
        400,
        'Свечи должны содержать конечные числа и строго возрастающее время.',
      );
    if (
      candle.high < Math.max(candle.open, candle.close, candle.low) ||
      candle.low > Math.min(candle.open, candle.close, candle.high)
    )
      throw new HttpError(400, 'High и Low не соответствуют диапазону OHLC.');
    previous = candle.time;
  }
}

/** Standard gzip/JSON, preserving the exact JavaScript numeric values. */
export function encodeMarketChunk(candles: readonly Candle[]): {
  data: Buffer;
  hash: string;
} {
  const json = JSON.stringify(
    candles.map(({ time, open, high, low, close }) => [
      time,
      open,
      high,
      low,
      close,
    ]),
  );
  return {
    data: gzipSync(json),
    hash: createHash('sha256').update(json).digest('hex'),
  };
}

export function decodeMarketChunk(data: Uint8Array): Candle[] {
  const values = JSON.parse(
    gunzipSync(data, { maxOutputLength: 2 * 1024 * 1024 }).toString('utf8'),
  ) as [number, number, number, number, number][];
  return values.map(([time, open, high, low, close]) => ({
    time,
    open,
    high,
    low,
    close,
  }));
}

function importState(dataset: Dataset): MarketImportState {
  return {
    id: dataset.id,
    datasetId: dataset.id,
    instrumentId: dataset.instrument_id,
    sequence: dataset.next_sequence,
    rows: dataset.row_count,
  };
}

function assertPageSize(limit: number): void {
  if (!Number.isInteger(limit) || limit < 1 || limit > MAX_PAGE_SIZE)
    throw new HttpError(
      400,
      `Размер порции должен быть от 1 до ${MAX_PAGE_SIZE}.`,
    );
}

/** Immutable published datasets, with bounded raw history reads and transactional uploads. */
export class PostgresMarketStore {
  constructor(
    private readonly sql: SQL,
    private readonly ownerId: string,
  ) {}

  async listInstruments(): Promise<Instrument[]> {
    return this.sql<Instrument[]>`
      SELECT i.id, i.ticker, i.dataset_id AS "datasetId", d.file_name AS "fileName",
        d.file_size AS "fileSize", d.row_count AS "rowCount", d.first_time AS "firstTime",
        d.last_time AS "lastTime", i.created_at AS "createdAt",
        d.price_precision AS "pricePrecision", i.point_size AS "pointSize"
      FROM market_instruments i JOIN market_datasets d ON d.owner_id=i.owner_id AND d.id=i.dataset_id
      WHERE i.owner_id=${this.ownerId} AND d.status='ready' ORDER BY i.created_at, i.id
    `;
  }

  async getInstrument(id: string, lock = false): Promise<Instrument> {
    if (lock)
      await this
        .sql`SELECT id FROM market_instruments WHERE owner_id=${this.ownerId} AND id=${id} FOR SHARE`;
    return this.instrument(id);
  }

  private async instrument(id: string, sql = this.sql): Promise<Instrument> {
    const [instrument] = await sql<Instrument[]>`
      SELECT i.id, i.ticker, i.dataset_id AS "datasetId", d.file_name AS "fileName",
        d.file_size AS "fileSize", d.row_count AS "rowCount", d.first_time AS "firstTime",
        d.last_time AS "lastTime", i.created_at AS "createdAt",
        d.price_precision AS "pricePrecision", i.point_size AS "pointSize"
      FROM market_instruments i JOIN market_datasets d ON d.owner_id=i.owner_id AND d.id=i.dataset_id
      WHERE i.owner_id=${this.ownerId} AND i.id=${id} AND d.status='ready'
    `;
    if (!instrument)
      throw new HttpError(404, 'Инструмент больше не существует.');
    return instrument;
  }

  private async dataset(
    id: string,
    sql = this.sql,
    lock = false,
  ): Promise<Dataset> {
    const [dataset] = lock
      ? await sql<Dataset[]>`
          SELECT id, instrument_id, expected_dataset_id, ticker, file_name, file_size, point_size,
            created_at, status, next_sequence, row_count, first_time, last_time, price_precision
          FROM market_datasets WHERE owner_id=${this.ownerId} AND id=${id} FOR UPDATE
        `
      : await sql<Dataset[]>`
          SELECT id, instrument_id, expected_dataset_id, ticker, file_name, file_size, point_size,
            created_at, status, next_sequence, row_count, first_time, last_time, price_precision
          FROM market_datasets WHERE owner_id=${this.ownerId} AND id=${id}
        `;
    if (!dataset) throw new HttpError(404, 'История инструмента не найдена.');
    return dataset;
  }

  async updateInstrument(
    id: string,
    ticker: string,
    pointSize: number,
  ): Promise<Instrument> {
    if (typeof ticker !== 'string' || !ticker.trim())
      throw new HttpError(400, 'Укажите тикер инструмента.');
    if (!Number.isFinite(pointSize) || pointSize <= 0)
      throw new HttpError(400, 'Размер пункта должен быть больше нуля.');
    const changed = await this.sql<{ id: string }[]>`
      UPDATE market_instruments SET ticker=${normalizeTicker(ticker)}, point_size=${pointSize}
      WHERE owner_id=${this.ownerId} AND id=${id} RETURNING id
    `;
    if (!changed.length)
      throw new HttpError(404, 'Инструмент больше не существует.');
    return this.instrument(id);
  }

  async deleteInstrument(id: string): Promise<void> {
    await this.sql.begin(async (sql) => {
      const [instrument] = await sql<{ dataset_id: string }[]>`
        SELECT dataset_id FROM market_instruments WHERE owner_id=${this.ownerId} AND id=${id} FOR UPDATE
      `;
      if (!instrument)
        throw new HttpError(404, 'Инструмент больше не существует.');
      await sql`DELETE FROM market_instruments WHERE owner_id=${this.ownerId} AND id=${id}`;
      await sql`DELETE FROM market_datasets WHERE owner_id=${this.ownerId} AND id=${instrument.dataset_id}`;
    });
  }

  async beginImport(input: BeginMarketImport): Promise<MarketImportState> {
    if (typeof input.ticker !== 'string' || !input.ticker.trim())
      throw new HttpError(400, 'Укажите тикер инструмента.');
    for (const key of ['id', 'datasetId', 'instrumentId'] as const) {
      const value = input[key];
      if (value !== undefined && (typeof value !== 'string' || !value.trim()))
        throw new HttpError(
          400,
          'Некорректный идентификатор инструмента или истории.',
        );
    }
    if (
      typeof input.fileName !== 'string' ||
      !Number.isSafeInteger(input.fileSize) ||
      input.fileSize <= 0
    )
      throw new HttpError(400, 'Выберите непустой CSV-файл.');
    try {
      validateCsvFile({ name: input.fileName, size: input.fileSize });
    } catch (cause) {
      throw new HttpError(
        400,
        cause instanceof Error ? cause.message : 'Некорректный CSV-файл.',
      );
    }
    if (!Number.isFinite(input.pointSize) || input.pointSize <= 0)
      throw new HttpError(400, 'Размер пункта должен быть больше нуля.');
    if (input.createdAt !== undefined && !Number.isSafeInteger(input.createdAt))
      throw new HttpError(400, 'Некорректная дата создания инструмента.');
    return this.sql.begin(async (sql) => {
      const existing = input.instrumentId
        ? await this.instrument(input.instrumentId, sql)
        : undefined;
      const instrumentId = existing?.id ?? input.id ?? crypto.randomUUID();
      if (input.datasetId) {
        const found = await sql<
          { id: string }[]
        >`SELECT id FROM market_datasets WHERE owner_id=${this.ownerId} AND id=${input.datasetId}`;
        if (found.length) {
          const saved = await this.dataset(input.datasetId, sql, true);
          if (
            saved.instrument_id !== instrumentId ||
            saved.expected_dataset_id !== (existing?.datasetId ?? null) ||
            saved.ticker !== normalizeTicker(input.ticker) ||
            saved.file_name !== input.fileName ||
            saved.file_size !== input.fileSize ||
            saved.point_size !== input.pointSize
          )
            throw new HttpError(
              409,
              'Существующий импорт относится к другому файлу или инструменту.',
            );
          return importState(saved);
        }
      }
      if (!existing) {
        const conflict = await sql<
          { id: string }[]
        >`SELECT id FROM market_instruments WHERE owner_id=${this.ownerId} AND id=${instrumentId}`;
        if (conflict.length)
          throw new HttpError(
            409,
            'Инструмент с этим идентификатором уже существует.',
          );
      }
      const id = input.datasetId ?? crypto.randomUUID();
      const found = await sql<
        { id: string }[]
      >`SELECT id FROM market_datasets WHERE owner_id=${this.ownerId} AND id=${id}`;
      if (found.length)
        throw new HttpError(
          409,
          'История с этим идентификатором уже существует.',
        );
      await sql`
        INSERT INTO market_datasets (owner_id,id,instrument_id,expected_dataset_id,ticker,file_name,file_size,point_size,created_at)
        VALUES (${this.ownerId},${id},${instrumentId},${existing?.datasetId ?? null},${normalizeTicker(input.ticker)},${input.fileName},${input.fileSize},${input.pointSize},${existing?.createdAt ?? input.createdAt ?? Date.now()})
      `;
      return importState(await this.dataset(id, sql));
    });
  }

  async getImportState(id: string): Promise<MarketImportState> {
    return importState(await this.dataset(id));
  }

  async appendImport(
    id: string,
    sequence: number,
    candles: Candle[],
  ): Promise<MarketImportState> {
    if (!Number.isInteger(sequence) || sequence < 0)
      throw new HttpError(400, 'Некорректный номер порции.');
    validateMarketChunk(candles);
    const encoded = encodeMarketChunk(candles);
    return this.sql.begin(async (sql) => {
      const dataset = await this.dataset(id, sql, true);
      if (sequence < dataset.next_sequence) {
        const [chunk] = await sql<{ content_hash: string }[]>`
          SELECT content_hash FROM market_second_chunks WHERE owner_id=${this.ownerId} AND dataset_id=${id} AND sequence=${sequence}
        `;
        if (chunk?.content_hash !== encoded.hash)
          throw new HttpError(
            409,
            'Повторная порция отличается от уже сохранённой.',
          );
        return importState(dataset);
      }
      if (dataset.status !== 'uploading')
        throw new HttpError(409, 'Импорт уже завершён.');
      if (sequence !== dataset.next_sequence)
        throw new HttpError(409, 'Порции импорта должны поступать по порядку.');
      validateMarketChunk(candles, dataset.last_time ?? undefined);
      const aggregator = new CandleAggregator();
      const bars = candles.flatMap((candle) => aggregator.add(candle));
      bars.push(...aggregator.flush());
      const records = bars.map((bar) => ({
        owner_id: this.ownerId,
        dataset_id: id,
        ...bar,
      }));
      await sql`
        INSERT INTO market_candles ${sql(records)}
        ON CONFLICT (owner_id,dataset_id,timeframe,time) DO UPDATE SET
          high=GREATEST(market_candles.high,EXCLUDED.high), low=LEAST(market_candles.low,EXCLUDED.low), close=EXCLUDED.close
      `;
      await sql`
        INSERT INTO market_second_chunks (owner_id,dataset_id,sequence,first_time,last_time,row_count,content_hash,data)
        VALUES (${this.ownerId},${id},${sequence},${candles[0].time},${candles[candles.length - 1].time},${candles.length},${encoded.hash},${encoded.data})
      `;
      let precision = dataset.price_precision;
      for (const candle of candles) {
        if (precision === 8) break;
        precision = Math.max(
          precision,
          pricePrecision(candle.open),
          pricePrecision(candle.high),
          pricePrecision(candle.low),
          pricePrecision(candle.close),
        );
      }
      await sql`
        UPDATE market_datasets SET next_sequence=next_sequence+1,row_count=row_count+${candles.length},
          first_time=COALESCE(first_time,${candles[0].time}),last_time=${candles[candles.length - 1].time},price_precision=${precision}
        WHERE owner_id=${this.ownerId} AND id=${id}
      `;
      return importState(await this.dataset(id, sql));
    });
  }

  async finishImport(id: string): Promise<Instrument> {
    return this.sql.begin(async (sql) => {
      const dataset = await this.dataset(id, sql, true);
      if (dataset.status === 'ready')
        return this.instrument(dataset.instrument_id, sql);
      if (!dataset.row_count)
        throw new HttpError(400, 'CSV-файл не содержит свечей.');
      const [current] = await sql<{ dataset_id: string }[]>`
        SELECT dataset_id FROM market_instruments WHERE owner_id=${this.ownerId} AND id=${dataset.instrument_id} FOR UPDATE
      `;
      if ((current?.dataset_id ?? null) !== dataset.expected_dataset_id)
        throw new HttpError(409, 'Инструмент уже изменён другим импортом.');
      await sql`UPDATE market_datasets SET status='ready' WHERE owner_id=${this.ownerId} AND id=${id}`;
      await sql`
        INSERT INTO market_instruments (owner_id,id,dataset_id,ticker,point_size,created_at)
        VALUES (${this.ownerId},${dataset.instrument_id},${id},${dataset.ticker},${dataset.point_size},${dataset.created_at})
        ON CONFLICT (owner_id,id) DO UPDATE SET dataset_id=EXCLUDED.dataset_id,ticker=EXCLUDED.ticker,point_size=EXCLUDED.point_size
      `;
      if (current)
        await sql`DELETE FROM market_datasets WHERE owner_id=${this.ownerId} AND id=${current.dataset_id}`;
      return this.instrument(dataset.instrument_id, sql);
    });
  }

  async cancelImport(id: string): Promise<void> {
    await this.sql.begin(async (sql) => {
      const dataset = await this.dataset(id, sql, true);
      if (dataset.status !== 'uploading')
        throw new HttpError(409, 'Готовую историю нельзя отменить как импорт.');
      await sql`DELETE FROM market_datasets WHERE owner_id=${this.ownerId} AND id=${id}`;
    });
  }

  async loadSeconds(
    datasetId: string,
    from: number,
    through: number,
    after?: number,
    limit = 2000,
  ): Promise<HistoryPage> {
    assertPageSize(limit);
    if (
      !Number.isFinite(from) ||
      !Number.isFinite(through) ||
      from > through ||
      (after !== undefined && !Number.isFinite(after))
    )
      throw new HttpError(400, 'Некорректный диапазон симуляции.');
    const dataset = await this.dataset(datasetId);
    if (dataset.status !== 'ready')
      throw new HttpError(404, 'История ещё не загружена.');
    if (
      through < (dataset.first_time ?? Infinity) ||
      from > (dataset.last_time ?? -Infinity) ||
      (after !== undefined &&
        after >= Math.min(through, dataset.last_time ?? through))
    )
      return { candles: [], hasMore: false, hasNewer: false };
    const chunks = await this.sql<{ data: Uint8Array }[]>`
      WITH candidates AS (
        SELECT sequence,last_time,row_count FROM market_second_chunks
        WHERE owner_id=${this.ownerId} AND dataset_id=${datasetId}
          AND last_time>=${Math.max(from, after ?? from)} AND first_time<=${through}
        ORDER BY last_time LIMIT ${limit + 2}
      ), counted AS (
        SELECT sequence,COALESCE(SUM(row_count) OVER (ORDER BY last_time ROWS BETWEEN UNBOUNDED PRECEDING AND 1 PRECEDING),0)
          - FIRST_VALUE(row_count) OVER (ORDER BY last_time) AS preceding_rows FROM candidates
      )
      SELECT chunk.data FROM counted JOIN market_second_chunks chunk
        ON chunk.owner_id=${this.ownerId} AND chunk.dataset_id=${datasetId} AND chunk.sequence=counted.sequence
      WHERE counted.preceding_rows<${limit + 1} ORDER BY chunk.sequence
    `;
    const candles: Candle[] = [];
    outer: for (const chunk of chunks) {
      for (const candle of decodeMarketChunk(chunk.data)) {
        if (candle.time < from || (after !== undefined && candle.time <= after))
          continue;
        if (candle.time > through) break outer;
        candles.push(candle);
        if (candles.length > limit) break outer;
      }
    }
    const hasMore = candles.length > limit;
    if (hasMore) candles.pop();
    return { candles, hasMore, hasNewer: false };
  }

  private async partialCandle(
    datasetId: string,
    timeframe: Timeframe,
    asOf: number,
  ): Promise<Candle | undefined> {
    const start = candleStart(asOf, timeframe);
    const minute = candleStart(asOf, '1m');
    const [prefix] = await this.sql<
      {
        first: number | null;
        last: number | null;
        high: number | null;
        low: number | null;
      }[]
    >`
      SELECT MIN(time) AS first,MAX(time) AS last,MAX(high) AS high,MIN(low) AS low FROM market_candles
      WHERE owner_id=${this.ownerId} AND dataset_id=${datasetId} AND timeframe='1m' AND time>=${start} AND time<${minute}
    `;
    let partial: Candle | undefined;
    if (
      prefix &&
      prefix.first !== null &&
      prefix.last !== null &&
      prefix.high !== null &&
      prefix.low !== null
    ) {
      const rows = await this.sql<Pick<Candle, 'time' | 'open' | 'close'>[]>`
        SELECT time,open,close FROM market_candles WHERE owner_id=${this.ownerId} AND dataset_id=${datasetId}
          AND timeframe='1m' AND (time=${prefix.first} OR time=${prefix.last}) ORDER BY time
      `;
      if (rows.length)
        partial = {
          time: start,
          open: rows[0].open,
          high: prefix.high,
          low: prefix.low,
          close: rows[rows.length - 1].close,
        };
    }
    let after: number | undefined;
    while (true) {
      const page = await this.loadSeconds(
        datasetId,
        minute,
        asOf,
        after,
        MAX_PAGE_SIZE,
      );
      for (const candle of page.candles) {
        if (partial) {
          partial.high = Math.max(partial.high, candle.high);
          partial.low = Math.min(partial.low, candle.low);
          partial.close = candle.close;
        } else partial = { ...candle, time: start };
      }
      if (!page.hasMore) return partial;
      after = page.candles.at(-1)?.time;
    }
  }

  async loadCandles(
    datasetId: string,
    timeframe: Timeframe,
    before?: number,
    limit = 800,
    after?: number,
    asOf?: number,
  ): Promise<HistoryPage> {
    assertPageSize(limit);
    if (!TIMEFRAMES.includes(timeframe))
      throw new HttpError(400, 'Неизвестный таймфрейм.');
    if (
      [before, after, asOf].some(
        (value) => value !== undefined && !Number.isFinite(value),
      ) ||
      (before !== undefined && after !== undefined)
    )
      throw new HttpError(400, 'Некорректная граница истории.');
    const dataset = await this.dataset(datasetId);
    if (dataset.status !== 'ready')
      throw new HttpError(404, 'История ещё не загружена.');
    const boundary = asOf === undefined ? null : candleStart(asOf, timeframe);
    const partial =
      asOf === undefined
        ? undefined
        : await this.partialCandle(datasetId, timeframe, asOf);
    const rows =
      after === undefined
        ? await this.sql<Candle[]>`
          SELECT time,open,high,low,close FROM market_candles WHERE owner_id=${this.ownerId} AND dataset_id=${datasetId} AND timeframe=${timeframe}
          AND (${boundary}::double precision IS NULL OR time<${boundary}) AND (${before ?? null}::double precision IS NULL OR time<${before ?? null})
          ORDER BY time DESC LIMIT ${limit}
        `
        : await this.sql<Candle[]>`
          SELECT time,open,high,low,close FROM market_candles WHERE owner_id=${this.ownerId} AND dataset_id=${datasetId} AND timeframe=${timeframe}
          AND (${boundary}::double precision IS NULL OR time<${boundary}) AND time>${after} ORDER BY time LIMIT ${limit}
        `;
    if (after === undefined) rows.reverse();
    if (
      partial &&
      (before === undefined || partial.time < before) &&
      (after === undefined || partial.time > after)
    )
      rows.push(partial);
    const candles =
      after === undefined ? rows.slice(-limit) : rows.slice(0, limit);
    const first = candles[0]?.time ?? after ?? before;
    const last = candles.at(-1)?.time ?? before ?? after;
    const [more] = await this.sql<{ older: boolean; newer: boolean }[]>`
      SELECT EXISTS(SELECT 1 FROM market_candles WHERE owner_id=${this.ownerId} AND dataset_id=${datasetId} AND timeframe=${timeframe}
        AND (${boundary}::double precision IS NULL OR time<${boundary}) AND time<${first ?? null}) AS older,
      EXISTS(SELECT 1 FROM market_candles WHERE owner_id=${this.ownerId} AND dataset_id=${datasetId} AND timeframe=${timeframe}
        AND (${boundary}::double precision IS NULL OR time<${boundary}) AND time>${last ?? null}) AS newer
    `;
    return {
      candles,
      hasMore:
        first !== undefined &&
        (more.older || (partial !== undefined && partial.time < first)),
      hasNewer:
        last !== undefined &&
        (more.newer || (partial !== undefined && partial.time > last)),
    };
  }

  async loadDrawings(instrumentId: string): Promise<string | undefined> {
    await this.instrument(instrumentId);
    const [saved] = await this.sql<
      { json: string }[]
    >`SELECT json FROM market_drawings WHERE owner_id=${this.ownerId} AND instrument_id=${instrumentId}`;
    return saved?.json;
  }

  async saveDrawings(instrumentId: string, json: string): Promise<void> {
    try {
      if (!Array.isArray(JSON.parse(json))) throw new Error();
    } catch {
      throw new HttpError(400, 'Некорректные данные рисунков.');
    }
    await this.sql.begin(async (sql) => {
      await this.instrument(instrumentId, sql);
      await sql`
        INSERT INTO market_drawings (owner_id,instrument_id,json) VALUES (${this.ownerId},${instrumentId},${json})
        ON CONFLICT (owner_id,instrument_id) DO UPDATE SET json=EXCLUDED.json
      `;
    });
  }
}
