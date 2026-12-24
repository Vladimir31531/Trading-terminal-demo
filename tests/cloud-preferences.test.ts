import { afterEach, describe, expect, test } from 'bun:test';
import {
  getCloudPreferences,
  initializeCloudPreferences,
  saveCloudPreferences,
  waitForPreferenceWrites,
} from '../src/infrastructure/cloud-preferences';

const originalFetch = globalThis.fetch;
afterEach(() => {
  globalThis.fetch = originalFetch;
});

describe('cloud preference persistence', () => {
  test('loads account settings before controls initialize', async () => {
    globalThis.fetch = (async () =>
      Response.json({
        timeZone: 'Europe/Chisinau',
        pointValues: { gold: '2.75', eur: '0.1' },
      })) as unknown as typeof fetch;
    await initializeCloudPreferences();
    expect(getCloudPreferences()).toEqual({
      timeZone: 'Europe/Chisinau',
      pointValues: { gold: '2.75', eur: '0.1' },
    });
  });

  test('serializes edits and merges instrument preferences without replacing other values', async () => {
    const writes: unknown[] = [];
    let releaseFirst: () => void = () => {};
    const firstRequest = new Promise<void>((resolve) => {
      releaseFirst = resolve;
    });
    globalThis.fetch = (async (
      _input: string | URL | Request,
      init?: RequestInit,
    ) => {
      if (!init?.method)
        return Response.json({
          timeZone: 'UTC',
          pointValues: { eur: '0.1' },
          tradeVolumes: { gold: '0.05' },
        });
      writes.push(JSON.parse(String(init.body)));
      if (writes.length === 1) await firstRequest;
      return new Response(null, { status: 204 });
    }) as unknown as typeof fetch;
    await initializeCloudPreferences();
    const first = saveCloudPreferences({ pointValues: { gold: '2' } });
    const second = saveCloudPreferences({
      pointValues: { gold: '2.75' },
      tradeVolumes: { eur: '0.12' },
    });
    const third = saveCloudPreferences({ timeZone: 'Europe/Chisinau' });
    let readyToResume = false;
    const waiting = waitForPreferenceWrites().then(() => {
      readyToResume = true;
    });
    await Promise.resolve();
    await Promise.resolve();
    expect(writes).toHaveLength(1);
    expect(readyToResume).toBe(false);
    releaseFirst();
    await Promise.all([first, second, third, waiting]);
    expect(readyToResume).toBe(true);
    expect(writes).toEqual([
      { pointValues: { gold: '2' } },
      { pointValues: { gold: '2.75' }, tradeVolumes: { eur: '0.12' } },
      { timeZone: 'Europe/Chisinau' },
    ]);
    expect(getCloudPreferences()).toEqual({
      timeZone: 'Europe/Chisinau',
      pointValues: { eur: '0.1', gold: '2.75' },
      tradeVolumes: { gold: '0.05', eur: '0.12' },
    });
  });

  test('reports a failed save without poisoning the next edit or changing the cached account setting', async () => {
    let rejectWrite = true;
    globalThis.fetch = (async (
      _input: string | URL | Request,
      init?: RequestInit,
    ) => {
      if (!init?.method)
        return Response.json({ timeZone: 'UTC', pointValues: {} });
      if (rejectWrite)
        return Response.json(
          { message: 'Сохранение недоступно.' },
          { status: 503 },
        );
      return new Response(null, { status: 204 });
    }) as unknown as typeof fetch;
    await initializeCloudPreferences();
    await expect(
      saveCloudPreferences({ timeZone: 'Asia/Tokyo' }),
    ).rejects.toThrow('Сохранение недоступно.');
    expect(getCloudPreferences().timeZone).toBe('UTC');
    rejectWrite = false;
    await saveCloudPreferences({ timeZone: 'Europe/Chisinau' });
    expect(getCloudPreferences().timeZone).toBe('Europe/Chisinau');
  });
});
