import {
  afterAll,
  afterEach,
  beforeAll,
  describe,
  expect,
  test,
} from 'bun:test';
import type { Candle, ImportProgress, Instrument } from '../src/domain/market';
import { importCloudMarket } from '../src/infrastructure/cloud-market-import';

const originalFetch = globalThis.fetch;
const readerDescriptor = Object.getOwnPropertyDescriptor(
  globalThis,
  'FileReader',
);
const slices: number[] = [];

class BrowserFileReader {
  onload?: (event: { target: { result: string } }) => void;
  onerror?: () => void;
  error?: Error;

  readAsText(blob: Blob) {
    slices.push(blob.size);
    void blob.text().then(
      (result) => this.onload?.({ target: { result } }),
      (cause) => {
        this.error = cause;
        this.onerror?.();
      },
    );
  }
}

beforeAll(() => {
  Object.defineProperty(globalThis, 'FileReader', {
    configurable: true,
    value: BrowserFileReader,
  });
});
afterEach(() => {
  globalThis.fetch = originalFetch;
  slices.length = 0;
});
afterAll(() => {
  if (readerDescriptor)
    Object.defineProperty(globalThis, 'FileReader', readerDescriptor);
  else Reflect.deleteProperty(globalThis, 'FileReader');
});

const instrument: Instrument = {
  id: 'gold',
  datasetId: 'dataset',
  ticker: 'XAU/USD',
  fileName: 'history.csv',
  fileSize: 1,
  rowCount: 10050,
  firstTime: 1767225600,
  lastTime: 1767235649,
  createdAt: 1,
  pointSize: 0.001,
};

function csv(rows: number, duplicateAt?: number): File {
  const lines = ['Time,Open,High,Low,Close,Volume'];
  for (let index = 0; index < rows; index++) {
    const seconds = duplicateAt === index ? index - 1 : index;
    lines.push(
      `${new Date((instrument.firstTime + seconds) * 1000).toISOString()},4323.698,4323.898,4323.698,4323.898,240`,
    );
  }
  return new File([lines.join('\n')], 'history.csv', { type: 'text/csv' });
}

interface RequestRecord {
  path: string;
  method: string;
  body?: string;
}

function mockService(
  onChunk?: (body: { sequence: number; candles: Candle[] }) => void,
) {
  const requests: RequestRecord[] = [];
  globalThis.fetch = (async (
    input: string | URL | Request,
    init?: RequestInit,
  ) => {
    const path =
      typeof input === 'string'
        ? input
        : input instanceof URL
          ? input.pathname
          : input.url;
    const record = {
      path,
      method: init?.method ?? 'GET',
      body: typeof init?.body === 'string' ? init.body : undefined,
    };
    requests.push(record);
    if (path === '/api/imports')
      return Response.json({ id: 'upload', sequence: 0 });
    if (path.endsWith('/chunks')) {
      onChunk?.(JSON.parse(record.body ?? '{}'));
      return Response.json({ ok: true });
    }
    if (path.endsWith('/complete')) return Response.json(instrument);
    if (record.method === 'DELETE') return new Response(null, { status: 204 });
    throw new Error(`Unexpected test request: ${path}`);
  }) as typeof fetch;
  return requests;
}

describe('cloud CSV streaming import', () => {
  test('reads bounded file slices, preserves every candle once, and uploads sequential small requests', async () => {
    const chunks: { sequence: number; candles: Candle[] }[] = [];
    const requests = mockService((body) => chunks.push(body));
    const progress: ImportProgress[] = [];
    const file = csv(10050);
    const result = await importCloudMarket(
      { ticker: 'xau/usd', pointSize: 0.001, file },
      (value) => progress.push(value),
    );

    expect(result).toEqual(instrument);
    expect(chunks.flatMap((chunk) => chunk.candles)).toHaveLength(10050);
    expect(chunks.map((chunk) => chunk.sequence)).toEqual(
      chunks.map((_, index) => index),
    );
    expect(chunks.every((chunk) => chunk.candles.length <= 4096)).toBe(true);
    expect(chunks[0].candles[0].time).toBe(instrument.firstTime);
    expect(chunks.at(-1)?.candles.at(-1)?.time).toBe(instrument.lastTime);
    expect(slices.length).toBeGreaterThan(1);
    expect(slices.every((size) => size <= 512 * 1024)).toBe(true);
    expect(
      requests
        .filter((request) => request.path.endsWith('/chunks'))
        .every((request) => (request.body?.length ?? 0) < 1024 * 1024),
    ).toBe(true);
    expect(progress.at(-1)).toEqual({
      phase: 'saving',
      percent: 100,
      rows: 10050,
    });
    expect(requests.some((request) => request.method === 'DELETE')).toBe(false);
  });

  test('rejects an invalid header and removes the unpublished upload without completing it', async () => {
    const requests = mockService();
    const file = new File(
      ['Date,Open,High,Low,Close,Volume\n2026-01-01T00:00:00Z,1,2,1,2,0'],
      'bad.csv',
    );
    await expect(
      importCloudMarket({ ticker: 'XAU/USD', file }, () => {}),
    ).rejects.toThrow('Заголовок CSV должен быть строго');
    expect(
      requests.map((request) => `${request.method} ${request.path}`),
    ).toEqual(['POST /api/imports', 'DELETE /api/imports/upload']);
  });

  test('validates ordering across file slices and never publishes partially imported history', async () => {
    const requests = mockService();
    await expect(
      importCloudMarket(
        { ticker: 'XAU/USD', file: csv(10050, 8300) },
        () => {},
      ),
    ).rejects.toThrow('время должно возрастать');
    expect(requests.some((request) => request.path.endsWith('/chunks'))).toBe(
      true,
    );
    expect(requests.some((request) => request.path.endsWith('/complete'))).toBe(
      false,
    );
    expect(requests.at(-1)?.method).toBe('DELETE');
  });

  test('aborts upload between batches and keeps the previous instrument unpublished', async () => {
    const controller = new AbortController();
    const requests = mockService(() => controller.abort());
    await expect(
      importCloudMarket(
        { ticker: 'XAU/USD', file: csv(10050) },
        () => {},
        controller.signal,
      ),
    ).rejects.toThrow();
    expect(
      requests.filter((request) => request.path.endsWith('/chunks')),
    ).toHaveLength(1);
    expect(requests.some((request) => request.path.endsWith('/complete'))).toBe(
      false,
    );
    expect(requests.at(-1)?.method).toBe('DELETE');
  });
});
