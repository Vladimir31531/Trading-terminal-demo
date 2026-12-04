import { afterEach, beforeEach, describe, expect, test } from 'bun:test';
import { setRuntimeConfig } from '../src/infrastructure/cloud-api';
import {
  exportLegacy,
  importLegacy,
} from '../src/infrastructure/legacy-migration';

const originalFetch = globalThis.fetch;
beforeEach(() => setRuntimeConfig({ mode: 'cloud' }));
afterEach(() => {
  globalThis.fetch = originalFetch;
  setRuntimeConfig({ mode: 'local' });
});

describe('non-destructive legacy transfer', () => {
  test('imports bounded batches preserving IDs, then uploads photos and settings separately', async () => {
    const source = {
      version: 1,
      tables: {
        tradeCharacteristics: [{ id: 'setup' }],
        sessions: [{ id: 'session' }],
        trades: Array.from({ length: 250 }, (_, index) => ({
          id: `old-trade-${index}`,
          sessionId: 'session',
          photo: index
            ? undefined
            : { name: 'old.png', url: '/api/history/photos/old-trade-0' },
        })),
        balanceHistory: [],
        pendingTradeReviews: [],
        suspendedSimulations: [],
      },
      photos: [
        {
          tradeId: 'old-trade-0',
          name: 'old.png',
          type: 'image/png',
          base64: btoa('original photo bytes'),
        },
      ],
      preferences: {
        timeZone: 'Europe/Chisinau',
        pointValues: { gold: '2.75' },
      },
    };
    const batches: { table: string; records: { id: string }[] }[] = [];
    const photos: number[] = [];
    const methods: string[] = [];
    let preferences: unknown;
    globalThis.fetch = (async (
      input: string | URL | Request,
      init?: RequestInit,
    ) => {
      const path = String(input);
      methods.push(init?.method ?? 'GET');
      if (path === '/api/history') {
        const request = JSON.parse(String(init?.body));
        if (request.action === 'checkLegacy')
          return Response.json({ conflicts: [] });
        batches.push(request.args[0]);
      } else if (path.startsWith('/api/history/photos/')) {
        if (!init?.method || init.method === 'GET')
          return Response.json(null, { status: 404 });
        const body = init?.body;
        if (!(body instanceof Blob))
          throw new Error('Expected a binary photo part.');
        photos.push(body.size);
      } else if (init?.method === 'PUT')
        preferences = JSON.parse(String(init.body));
      else return Response.json(source.preferences);
      return Response.json(null);
    }) as unknown as typeof fetch;
    const file = new File([JSON.stringify(source)], 'old-history.json');
    const original = await file.text();
    await importLegacy(file);
    expect(batches.map((batch) => batch.table)).toEqual([
      'tradeCharacteristics',
      'sessions',
      'trades',
      'trades',
    ]);
    expect(batches.every((batch) => batch.records.length <= 200)).toBe(true);
    expect(
      batches
        .filter((batch) => batch.table === 'trades')
        .flatMap((batch) => batch.records.map((record) => record.id)),
    ).toEqual(source.tables.trades.map((trade) => trade.id));
    expect(photos).toEqual(['original photo bytes'.length]);
    expect(preferences).toEqual(source.preferences);
    expect(methods).not.toContain('DELETE');
    expect(await file.text()).toBe(original);
  });

  test('rejects malformed exports before making requests or touching local storage', async () => {
    let requests = 0;
    globalThis.fetch = (async () => {
      requests++;
      return Response.json(null);
    }) as unknown as typeof fetch;
    for (const text of [
      'not json',
      '{}',
      '{"version":2,"tables":{}}',
      '{"version":1,"tables":{}}',
    ]) {
      await expect(
        importLegacy(new File([text], 'bad.json')),
      ).rejects.toThrow();
    }
    expect(requests).toBe(0);
  });

  test('does not open the old IndexedDB from the cloud origin', async () => {
    await expect(exportLegacy()).rejects.toThrow('в локальной версии');
  });

  test('stops before history writes when a later preflight batch conflicts', async () => {
    const writes: string[] = [];
    globalThis.fetch = (async (_input: unknown, init?: RequestInit) => {
      const request = JSON.parse(String(init?.body));
      writes.push(request.action);
      return Response.json({
        conflicts:
          request.args[0].table === 'sessions'
            ? [{ id: 'existing', reason: 'Сессия уже изменена' }]
            : [],
      });
    }) as unknown as typeof fetch;
    await expect(
      importLegacy(
        new File(
          [
            JSON.stringify({
              version: 1,
              tables: {
                tradeCharacteristics: [{ id: 'definition' }],
                sessions: [{ id: 'existing' }],
                trades: [],
                balanceHistory: [],
                pendingTradeReviews: [],
                suspendedSimulations: [],
              },
            }),
          ],
          'history.json',
        ),
      ),
    ).rejects.toThrow('Сессия уже изменена');
    expect(writes).toEqual(['checkLegacy', 'checkLegacy']);
  });

  test('checks photo bytes before writing history and skips identical existing photos', async () => {
    const archive = {
      version: 1,
      tables: {
        tradeCharacteristics: [],
        sessions: [{ id: 'session' }],
        trades: [{ id: 'trade' }],
        balanceHistory: [],
        pendingTradeReviews: [],
        suspendedSimulations: [],
      },
      photos: [
        {
          tradeId: 'trade',
          name: 'photo.png',
          type: 'image/png',
          base64: btoa('photo'),
        },
      ],
    };
    const file = new File([JSON.stringify(archive)], 'history.json');
    let contents = 'different';
    const writes: string[] = [];
    globalThis.fetch = (async (input: unknown, init?: RequestInit) => {
      if (String(input).startsWith('/api/history/photos/')) {
        if (init?.method === 'POST')
          throw new Error('Existing photo must not be uploaded again');
        return new Response(contents, {
          headers: { 'Content-Type': 'image/png' },
        });
      }
      const request = JSON.parse(String(init?.body));
      if (request.action === 'checkLegacy')
        return Response.json({ conflicts: [] });
      writes.push(request.action);
      return Response.json(null);
    }) as unknown as typeof fetch;
    await expect(importLegacy(file)).rejects.toThrow('отличается от облачного');
    expect(writes).toEqual([]);
    contents = 'photo';
    await importLegacy(file);
    expect(writes).toEqual(['importLegacy', 'importLegacy']);
  });
});
