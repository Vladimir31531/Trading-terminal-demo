import { Database } from 'bun:sqlite';
import { afterEach, describe, expect, test } from 'bun:test';
import { mkdtemp, readFile, rm, stat, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, resolve, sep } from 'node:path';
import { migrateLocalMarket } from '../server/cloud/import-local-market';
import type { BeginMarketImport } from '../server/cloud/market-store';
import type { Candle, Instrument } from '../src/domain/market';

const directories: string[] = [];
const servers: ReturnType<typeof Bun.serve>[] = [];
const password = 'only-a-local-fixture-password';
const drawings = '[{"type":"horizontal","price":100}]';

afterEach(async () => {
  for (const server of servers.splice(0)) await server.stop(true);
  for (const directory of directories.splice(0)) {
    if (
      !resolve(directory).startsWith(
        `${resolve(tmpdir())}${sep}terminal-market-transfer-`,
      )
    )
      throw new Error('Unexpected fixture directory');
    await rm(directory, { recursive: true, force: true });
  }
});

async function fixture(count = 9000) {
  const directory = await mkdtemp(join(tmpdir(), 'terminal-market-transfer-'));
  directories.push(directory);
  const file = join(directory, 'history.csv');
  const start = Date.parse('2026-01-01T00:00:00Z') / 1000;
  const candles: Candle[] = Array.from({ length: count }, (_, index) => ({
    time: start + index,
    open: 100,
    high: 101,
    low: 99,
    close: 100.5,
  }));
  await writeFile(
    file,
    `\uFEFFTime,Open,High,Low,Close,Volume\r\n${candles.map((candle) => `"${new Date(candle.time * 1000).toISOString()}",100,101,99,100.5,"ignored, volume"`).join('\r\n')}`,
  );
  const source = await stat(file);
  const instrument: Instrument = {
    id: crypto.randomUUID(),
    datasetId: crypto.randomUUID(),
    ticker: 'TEST',
    fileName: 'history.csv',
    fileSize: source.size,
    rowCount: count,
    firstTime: start,
    lastTime: start + count - 1,
    createdAt: 1700000000123,
    pricePrecision: 1,
    pointSize: 0.1,
  };
  const databaseFile = join(directory, 'market.sqlite');
  const database = new Database(databaseFile);
  database.run(`
    CREATE TABLE datasets(id TEXT PRIMARY KEY,sourcePath TEXT,sourceSize INTEGER,sourceModifiedAt REAL);
    CREATE TABLE instruments(id TEXT PRIMARY KEY,datasetId TEXT,ticker TEXT,fileName TEXT,fileSize INTEGER,rowCount INTEGER,firstTime REAL,lastTime REAL,createdAt INTEGER,pricePrecision INTEGER,pointSize REAL);
    CREATE TABLE drawings(instrumentId TEXT PRIMARY KEY,json TEXT);
  `);
  database
    .query('INSERT INTO datasets VALUES (?,?,?,?)')
    .run(instrument.datasetId, file, source.size, source.mtimeMs);
  database
    .query('INSERT INTO instruments VALUES (?,?,?,?,?,?,?,?,?,?,?)')
    .run(
      instrument.id,
      instrument.datasetId,
      instrument.ticker,
      instrument.fileName,
      instrument.fileSize,
      count,
      start,
      instrument.lastTime,
      instrument.createdAt,
      1,
      0.1,
    );
  database
    .query('INSERT INTO drawings VALUES (?,?)')
    .run(instrument.id, drawings);
  database.close();
  return { directory, file, databaseFile, instrument, candles };
}

type LocalFixture = Awaited<ReturnType<typeof fixture>>;

function cloud(fixture: LocalFixture, resumeSequence = 0) {
  let ready: Instrument | undefined;
  let job: BeginMarketImport | undefined;
  let nextSequence = resumeSequence;
  const rows = resumeSequence ? fixture.candles.slice(0, 8192) : [];
  let savedDrawings: string | undefined;
  const batches: { sequence: number; length: number }[] = [];
  const beginBodies: BeginMarketImport[] = [];
  let transientFailure = false;
  const server = Bun.serve({
    hostname: '127.0.0.1',
    port: 0,
    async fetch(request) {
      const url = new URL(request.url);
      if (url.pathname === '/api/auth/sign-in/email') {
        const input = (await request.json()) as {
          email: string;
          password: string;
        };
        if (
          input.email !== 'owner@terminal.local' ||
          input.password !== password
        )
          return new Response(null, { status: 401 });
        return Response.json(
          { user: { id: 'owner' } },
          {
            headers: {
              'Set-Cookie': 'fixture-session=private; HttpOnly; Path=/',
            },
          },
        );
      }
      if (
        request.headers.get('Cookie') !== 'fixture-session=private' ||
        request.headers.get('Origin') !== url.origin ||
        request.headers.get('X-Terminal-Client') !== 'web'
      )
        return new Response(null, { status: 403 });
      const state = () => ({
        id: fixture.instrument.datasetId,
        datasetId: fixture.instrument.datasetId,
        instrumentId: fixture.instrument.id,
        sequence: nextSequence,
        rows: rows.length,
      });
      if (request.method === 'GET' && url.pathname === '/api/instruments')
        return Response.json(ready ? [ready] : []);
      if (request.method === 'POST' && url.pathname === '/api/imports') {
        job = (await request.json()) as BeginMarketImport;
        beginBodies.push(job);
        return Response.json(state());
      }
      if (
        request.method === 'POST' &&
        url.pathname === `/api/imports/${fixture.instrument.datasetId}/chunks`
      ) {
        if (transientFailure) {
          transientFailure = false;
          return Response.json(
            { message: 'Temporary unavailable' },
            { status: 503 },
          );
        }
        const input = (await request.json()) as {
          sequence: number;
          candles: Candle[];
        };
        if (input.sequence !== nextSequence)
          return Response.json({ message: 'Wrong sequence' }, { status: 409 });
        batches.push({
          sequence: input.sequence,
          length: input.candles.length,
        });
        rows.push(...input.candles);
        nextSequence++;
        return Response.json(state());
      }
      if (
        request.method === 'POST' &&
        url.pathname === `/api/imports/${fixture.instrument.datasetId}/complete`
      ) {
        ready = {
          ...fixture.instrument,
          createdAt: job?.createdAt ?? 0,
          rowCount: rows.length,
        };
        return Response.json(ready);
      }
      if (url.pathname === `/api/drawings/${fixture.instrument.id}`) {
        if (request.method === 'GET')
          return Response.json({ json: savedDrawings });
        savedDrawings = ((await request.json()) as { json: string }).json;
        return Response.json(null);
      }
      return new Response(null, { status: 404 });
    },
  });
  servers.push(server);
  return {
    origin: `http://127.0.0.1:${server.port}`,
    batches,
    beginBodies,
    get rows() {
      return rows;
    },
    get drawings() {
      return savedDrawings;
    },
    get ready() {
      return ready;
    },
    failNextChunk() {
      transientFailure = true;
    },
    changeDrawings(json: string) {
      savedDrawings = json;
    },
  };
}

describe('one-time local market migration', () => {
  test('copies IDs, settings, bounded candle batches and drawings; retry leaves local files unchanged and skips published data', async () => {
    const local = await fixture();
    const databaseBefore = await readFile(local.databaseFile);
    const sourceBefore = await readFile(local.file);
    const remote = cloud(local);
    const options = {
      cloudUrl: remote.origin,
      password,
      dataDir: local.directory,
      onProgress: () => {},
    };
    expect(await migrateLocalMarket(options)).toEqual({
      imported: 1,
      skipped: 0,
      rows: 9000,
    });
    expect(remote.beginBodies[0]).toEqual({
      id: local.instrument.id,
      datasetId: local.instrument.datasetId,
      ticker: 'TEST',
      fileName: 'history.csv',
      fileSize: local.instrument.fileSize,
      pointSize: 0.1,
      createdAt: local.instrument.createdAt,
    });
    expect(remote.batches).toEqual([
      { sequence: 0, length: 8192 },
      { sequence: 1, length: 808 },
    ]);
    expect(remote.rows).toEqual(local.candles);
    expect(remote.drawings).toBe(drawings);
    expect(remote.ready?.createdAt).toBe(local.instrument.createdAt);
    expect(await migrateLocalMarket(options)).toEqual({
      imported: 0,
      skipped: 1,
      rows: 0,
    });
    expect(remote.batches).toHaveLength(2);
    expect(await readFile(local.databaseFile)).toEqual(databaseBefore);
    expect(await readFile(local.file)).toEqual(sourceBefore);
    remote.changeDrawings('[{"type":"different-cloud-drawing"}]');
    let error: unknown;
    try {
      await migrateLocalMarket(options);
    } catch (cause) {
      error = cause;
    }
    expect((error as Error).message).toContain('не перезаписаны');
    expect(remote.drawings).toBe('[{"type":"different-cloud-drawing"}]');
  });

  test('resumes accepted batches and retries a transient server failure without resending the completed prefix', async () => {
    const local = await fixture();
    const remote = cloud(local, 1);
    remote.failNextChunk();
    const result = await migrateLocalMarket({
      cloudUrl: remote.origin,
      password,
      dataDir: local.directory,
      onProgress: () => {},
    });
    expect(result.imported).toBe(1);
    expect(remote.batches).toEqual([{ sequence: 1, length: 808 }]);
    expect(remote.rows).toEqual(local.candles);
  });

  test('refuses changed source files and unsafe cloud URLs without creating uploads', async () => {
    const local = await fixture(2);
    const remote = cloud(local);
    await writeFile(local.file, 'changed');
    let error: unknown;
    try {
      await migrateLocalMarket({
        cloudUrl: remote.origin,
        password,
        dataDir: local.directory,
      });
    } catch (cause) {
      error = cause;
    }
    expect((error as Error).message).toContain(
      'изменён после локального импорта',
    );
    expect(remote.beginBodies).toEqual([]);
    for (const cloudUrl of [
      'http://example.com',
      'https://name:secret@example.com',
      'https://example.com/dashboard',
    ]) {
      try {
        await migrateLocalMarket({
          cloudUrl,
          password,
          dataDir: local.directory,
        });
      } catch (cause) {
        error = cause;
      }
      expect((error as Error).message).toContain('HTTPS-адресом приложения');
    }
  });
});

const testCloudUrl = process.env.TEST_CLOUD_URL;
test.skipIf(testCloudUrl !== 'http://127.0.0.1:4001')(
  'copies an isolated SQLite fixture through the real local cloud API and PostgreSQL',
  async () => {
    const local = await fixture(9000);
    const origin = testCloudUrl as string;
    const ownerPassword = process.env.INITIAL_OWNER_PASSWORD ?? '';
    const login = await fetch(`${origin}/api/auth/sign-in/email`, {
      method: 'POST',
      headers: { Origin: origin, 'Content-Type': 'application/json' },
      body: JSON.stringify({
        email: 'owner@terminal.local',
        password: ownerPassword,
      }),
    });
    expect(login.status).toBe(200);
    const cookie = login.headers
      .getSetCookie()
      .map((value) => value.split(';', 1)[0])
      .join('; ');
    const headers = {
      Origin: origin,
      Cookie: cookie,
      'X-Terminal-Client': 'web',
    };
    try {
      const options = {
        cloudUrl: origin,
        password: ownerPassword,
        dataDir: local.directory,
        onProgress: () => {},
      };
      expect(await migrateLocalMarket(options)).toEqual({
        imported: 1,
        skipped: 0,
        rows: 9000,
      });
      const instruments = (await (
        await fetch(`${origin}/api/instruments`, { headers })
      ).json()) as Instrument[];
      expect(
        instruments.find((instrument) => instrument.id === local.instrument.id),
      ).toMatchObject({
        datasetId: local.instrument.datasetId,
        createdAt: local.instrument.createdAt,
        rowCount: 9000,
      });
      const query = new URLSearchParams({
        datasetId: local.instrument.datasetId,
        from: String(local.instrument.firstTime + 8190),
        through: String(local.instrument.firstTime + 8200),
        limit: '20',
      });
      const seconds = (await (
        await fetch(`${origin}/api/seconds?${query}`, { headers })
      ).json()) as { candles: Candle[] };
      expect(seconds.candles).toEqual(local.candles.slice(8190, 8201));
      const savedDrawings = (await (
        await fetch(`${origin}/api/drawings/${local.instrument.id}`, {
          headers,
        })
      ).json()) as { json: string };
      expect(savedDrawings.json).toBe(drawings);
      expect(await migrateLocalMarket(options)).toEqual({
        imported: 0,
        skipped: 1,
        rows: 0,
      });
    } finally {
      const removed = await fetch(
        `${origin}/api/instruments/${local.instrument.id}`,
        { method: 'DELETE', headers },
      );
      expect([200, 204, 404]).toContain(removed.status);
    }
  },
  15000,
);
