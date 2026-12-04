import { afterAll, beforeAll, describe, expect, test } from 'bun:test';
import { SQL } from 'bun';
import {
  type BeginMarketImport,
  decodeMarketChunk,
  encodeMarketChunk,
  MARKET_CHUNK_ROWS,
  PostgresMarketStore,
  validateMarketChunk,
} from '../server/cloud/market-store';
import { CandleAggregator } from '../src/domain/aggregation';
import { type Candle, TIMEFRAMES, type Timeframe } from '../src/domain/market';

const start = Date.parse('2026-01-01T00:00:00Z') / 1000;
function candle(second: number): Candle {
  const price = 100 + (second % 17) / 1000;
  return {
    time: start + second,
    open: price,
    high: price + 0.02,
    low: price - 0.01,
    close: price + 0.001,
  };
}

describe('cloud market batches', () => {
  test('roundtrips exact OHLC values and timestamps without retaining field names or volume', () => {
    const rows = [
      candle(0),
      {
        time: start + 0.123,
        open: -0.00000001,
        high: 1e25,
        low: -1234.12345678,
        close: 0.2,
      },
    ];
    validateMarketChunk(rows);
    const encoded = encodeMarketChunk(rows);
    expect(decodeMarketChunk(encoded.data)).toEqual(rows);
    expect(encoded.hash).toHaveLength(64);
    expect(
      encodeMarketChunk(
        rows.map((row) => ({
          close: row.close,
          low: row.low,
          high: row.high,
          open: row.open,
          time: row.time,
        })),
      ).hash,
    ).toBe(encoded.hash);
    expect(encodeMarketChunk([candle(1)]).hash).not.toBe(encoded.hash);
  });

  test('accepts maximum sized ordered batches while rejecting empty or oversized requests', () => {
    expect(() =>
      validateMarketChunk(
        Array.from({ length: MARKET_CHUNK_ROWS }, (_, index) => candle(index)),
      ),
    ).not.toThrow();
    expect(() => validateMarketChunk([])).toThrow('В порции должно быть');
    expect(() =>
      validateMarketChunk(
        Array.from({ length: MARKET_CHUNK_ROWS + 1 }, (_, index) =>
          candle(index),
        ),
      ),
    ).toThrow('В порции должно быть');
  });

  test('validates ordering within a batch and against the preceding persisted batch', () => {
    expect(() => validateMarketChunk([candle(1), candle(1)])).toThrow(
      'строго возрастающее время',
    );
    expect(() => validateMarketChunk([candle(2), candle(1)])).toThrow(
      'строго возрастающее время',
    );
    expect(() => validateMarketChunk([candle(2)], start + 2)).toThrow(
      'строго возрастающее время',
    );
    expect(() => validateMarketChunk([candle(2)], start + 1)).not.toThrow();
  });

  test('rejects nonnumeric, infinite, invalid calendar timestamps and inconsistent OHLC', () => {
    for (const bad of [
      { ...candle(0), time: NaN },
      { ...candle(0), time: 1e100 },
      { ...candle(0), high: Infinity },
      { ...candle(0), open: '100' } as unknown as Candle,
      { ...candle(0), high: 50 },
      { ...candle(0), low: 150 },
      null as unknown as Candle,
    ])
      expect(() => validateMarketChunk([bad])).toThrow();
  });
});

/** Run against a dedicated development/test database, never a production URL. */
describe.skipIf(!process.env.TEST_DATABASE_URL)(
  'PostgreSQL market persistence',
  () => {
    let sql: SQL;
    let store: PostgresMarketStore;
    const owner = `market-test-${crypto.randomUUID()}`;
    const otherOwner = `market-test-${crypto.randomUUID()}`;
    const input = {
      ticker: 'test',
      fileName: 'prices.csv',
      fileSize: 1024,
      pointSize: 0.1,
    };

    beforeAll(async () => {
      sql = new SQL(process.env.TEST_DATABASE_URL as string, { max: 3 });
      await sql
        .unsafe(
          await Bun.file(
            new URL(
              '../server/cloud/migrations/002-market.sql',
              import.meta.url,
            ),
          ).text(),
        )
        .simple();
      store = new PostgresMarketStore(sql, owner);
    });
    afterAll(async () => {
      if (!sql) return;
      await sql`DELETE FROM market_instruments WHERE owner_id IN (${owner},${otherOwner})`;
      await sql`DELETE FROM market_datasets WHERE owner_id IN (${owner},${otherOwner})`;
      await sql.close();
    });

    function aggregate(rows: Candle[], timeframe: Timeframe): Candle[] {
      const aggregator = new CandleAggregator();
      const bars = rows.flatMap((row) => aggregator.add(row));
      bars.push(...aggregator.flush());
      return bars
        .filter((bar) => bar.timeframe === timeframe)
        .map(({ timeframe: _timeframe, ...row }) => row);
    }

    // Await I/O before assertions: Bun 1.3.14's async rejection matcher can stall native SQL reads.
    async function expectFailure(operation: Promise<unknown>, message: string) {
      let error: unknown;
      try {
        await operation;
      } catch (cause) {
        error = cause;
      }
      expect(error).toBeInstanceOf(Error);
      expect((error as Error).message).toContain(message);
    }

    test('rejects missing or mistyped import fields before persisting any dataset', async () => {
      for (const bad of [
        {},
        { ...input, ticker: null },
        { ...input, pointSize: 0 },
        { ...input, fileSize: '100' },
        { ...input, fileName: 'not-a-csv.txt' },
        { ...input, instrumentId: {} },
        { ...input, id: 42 },
        { ...input, datasetId: '' },
      ]) {
        let error: unknown;
        try {
          await store.beginImport(bad as unknown as BeginMarketImport);
        } catch (cause) {
          error = cause;
        }
        expect(error).toMatchObject({ status: 400 });
      }
      const [row] = await sql<
        { count: string }[]
      >`SELECT COUNT(*)::text AS count FROM market_datasets WHERE owner_id=${owner}`;
      expect(row.count).toBe('0');
    });

    test('imports sequential batches, retries safely, preserves identifiers and reconstructs all timeframes without future data', async () => {
      const rows = Array.from({ length: 12500 }, (_, index) => candle(index));
      rows[100] = { ...rows[100], high: 10000 };
      const job = await store.beginImport({
        ...input,
        id: 'legacy-instrument',
        datasetId: 'legacy-dataset',
        createdAt: 1700000000123,
      });
      expect(job.sequence).toBe(0);
      expect(await store.listInstruments()).toEqual([]);
      await expectFailure(
        store.loadSeconds(job.id, start, start + 10),
        'ещё не загружена',
      );
      const first = rows.slice(0, 4096);
      expect((await store.appendImport(job.id, 0, first)).sequence).toBe(1);
      const resumed = await store.beginImport({
        ...input,
        id: 'legacy-instrument',
        datasetId: 'legacy-dataset',
        createdAt: 1700000000123,
      });
      expect(resumed).toMatchObject({ sequence: 1, rows: 4096 });
      expect(await store.getImportState(job.id)).toEqual(resumed);
      await expectFailure(
        store.beginImport({
          ...input,
          id: 'legacy-instrument',
          datasetId: 'legacy-dataset',
          fileSize: input.fileSize + 1,
        }),
        'другому файлу',
      );
      expect(
        (await store.appendImport(job.id, 1, rows.slice(4096, 8192))).rows,
      ).toBe(8192);
      expect((await store.appendImport(job.id, 0, first)).sequence).toBe(2);
      const different = first.map((row, index) =>
        index ? row : { ...row, close: row.high },
      );
      await expectFailure(
        store.appendImport(job.id, 0, different),
        'отличается',
      );
      await expectFailure(
        store.appendImport(job.id, 3, [candle(13000)]),
        'по порядку',
      );
      await expectFailure(
        store.appendImport(job.id, 2, [candle(8191)]),
        'строго возрастающее',
      );
      await store.appendImport(job.id, 2, rows.slice(8192));
      const instrument = await store.finishImport(job.id);
      expect(instrument).toMatchObject({
        id: 'legacy-instrument',
        datasetId: 'legacy-dataset',
        ticker: 'TEST',
        rowCount: 12500,
        firstTime: start,
        lastTime: start + 12499,
        pointSize: 0.1,
        createdAt: 1700000000123,
      });
      expect(await store.finishImport(job.id)).toEqual(instrument);
      for (const timeframe of TIMEFRAMES) {
        const expected = aggregate(rows, timeframe);
        expect(
          (await store.loadCandles(job.id, timeframe, undefined, 5000)).candles,
        ).toEqual(expected);
        const snapshot = await store.loadCandles(
          job.id,
          timeframe,
          undefined,
          5000,
          undefined,
          start + 95,
        );
        expect(snapshot.candles).toEqual(
          aggregate(rows.slice(0, 96), timeframe),
        );
        expect(snapshot.hasNewer).toBe(false);
      }
      const page = await store.loadSeconds(
        job.id,
        start + 8190,
        start + 8210,
        undefined,
        15,
      );
      expect(page.candles).toEqual(rows.slice(8190, 8205));
      expect(page.hasMore).toBe(true);
      const tail = await store.loadSeconds(
        job.id,
        start + 8190,
        start + 8210,
        page.candles.at(-1)?.time,
        15,
      );
      expect(tail.candles).toEqual(rows.slice(8205, 8211));
      expect(tail.hasMore).toBe(false);
      expect(tail.hasNewer).toBe(false);
      const cursorPage = await store.loadCandles(
        job.id,
        '1m',
        undefined,
        3,
        start + 60,
        start + 240,
      );
      expect(cursorPage.candles.map((row) => row.time)).toEqual([
        start + 120,
        start + 180,
        start + 240,
      ]);
      expect(cursorPage.hasMore).toBe(true);
      expect(cursorPage.hasNewer).toBe(false);
      expect(
        (await store.loadCandles(job.id, '1m', start + 120, 1)).candles[0].time,
      ).toBe(start + 60);
      await expectFailure(store.cancelImport(job.id), 'Готовую историю');
    });

    test('handles sparse and small chunks without dropping pagination or revealing another owner', async () => {
      const job = await store.beginImport({
        ...input,
        id: 'sparse',
        datasetId: 'sparse-data',
      });
      const times = [0, 1, 120, 121, 1000, 100000];
      for (let sequence = 0; sequence < times.length; sequence++)
        await store.appendImport(job.id, sequence, [candle(times[sequence])]);
      const instrument = await store.finishImport(job.id);
      const page = await store.loadSeconds(
        job.id,
        start,
        start + 200000,
        start,
        3,
      );
      expect(page.candles.map((row) => row.time)).toEqual([
        start + 1,
        start + 120,
        start + 121,
      ]);
      expect(page.hasMore).toBe(true);
      expect(
        (await store.loadSeconds(job.id, start + 1001, start + 2000)).candles,
      ).toEqual([]);
      const other = new PostgresMarketStore(sql, otherOwner);
      await expectFailure(
        other.loadSeconds(job.id, start, start + 200000),
        'не найдена',
      );
      await expectFailure(other.loadDrawings(instrument.id), 'не существует');
      await expectFailure(
        other.appendImport(job.id, times.length, [candle(200000)]),
        'не найдена',
      );
      const clone = await other.beginImport({
        ...input,
        id: instrument.id,
        datasetId: instrument.datasetId,
      });
      await other.appendImport(clone.id, 0, [candle(50)]);
      await other.finishImport(clone.id);
      await store.deleteInstrument(instrument.id);
      expect(
        (await other.loadSeconds(clone.id, start, start + 100)).candles,
      ).toEqual([candle(50)]);
    });

    test('publishes replacements atomically, rejects stale replacements and preserves drawings', async () => {
      const original = await store.beginImport({ ...input, id: 'replacement' });
      await store.appendImport(original.id, 0, [candle(1)]);
      const instrument = await store.finishImport(original.id);
      await store.saveDrawings(instrument.id, '[{"type":"line"}]');
      await expectFailure(
        store.saveDrawings(instrument.id, '{"type":"line"}'),
        'рисунков',
      );
      const update = await store.beginImport({
        ...input,
        ticker: 'renamed',
        instrumentId: instrument.id,
      });
      const stale = await store.beginImport({
        ...input,
        instrumentId: instrument.id,
      });
      expect(
        (await store.listInstruments()).find(
          (item) => item.id === instrument.id,
        )?.datasetId,
      ).toBe(original.id);
      await store.appendImport(update.id, 0, [candle(2)]);
      await store.appendImport(stale.id, 0, [candle(3)]);
      const replaced = await store.finishImport(update.id);
      expect(replaced).toMatchObject({
        id: instrument.id,
        datasetId: update.id,
        ticker: 'RENAMED',
        createdAt: instrument.createdAt,
      });
      expect(await store.loadDrawings(instrument.id)).toBe('[{"type":"line"}]');
      await expectFailure(
        store.loadSeconds(original.id, start, start + 10),
        'не найдена',
      );
      await expectFailure(
        store.finishImport(stale.id),
        'изменён другим импортом',
      );
      await store.cancelImport(stale.id);
      await expectFailure(
        store.loadSeconds(stale.id, start, start + 10),
        'не найдена',
      );
    });
  },
);
