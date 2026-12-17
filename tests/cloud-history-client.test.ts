import { afterEach, beforeEach, describe, expect, test } from 'bun:test';
import type { SessionRecovery } from '../src/domain/saved-simulation';
import { buildRecoveredSimulation } from '../src/domain/session-recovery';
import type { BalanceHistoryEntry, ClosedTrade } from '../src/domain/trading';
import { setRuntimeConfig } from '../src/infrastructure/cloud-api';
import { tradingHistory } from '../src/infrastructure/trading-history';

const originalFetch = globalThis.fetch;
beforeEach(() => setRuntimeConfig({ mode: 'cloud' }));
afterEach(() => {
  globalThis.fetch = originalFetch;
  setRuntimeConfig({ mode: 'local' });
});

const trade: ClosedTrade = {
  id: 'trade one',
  sessionId: 'session',
  ticket: 1,
  instrumentId: 'gold',
  ticker: 'XAU/USD',
  side: 'buy',
  kind: 'market',
  volume: 0.01,
  entryPrice: 4000,
  exitPrice: 4001,
  openedAt: 1,
  closedAt: 2,
  profit: 1,
  closeReason: 'manual',
};
const balance: BalanceHistoryEntry = {
  id: 'balance',
  sessionId: 'session',
  sequence: 1,
  time: 2,
  kind: 'trade',
  change: 1,
  balance: 1001,
  tradeId: trade.id,
};

describe('cloud history transport', () => {
  test('loads drawings by session identity and distinguishes an empty drawing set from absent data', async () => {
    const paths: string[] = [];
    let json: string | undefined = '[{"id":"line-one"}]';
    globalThis.fetch = (async (input: string | URL | Request) => {
      paths.push(String(input));
      return Response.json({ json });
    }) as unknown as typeof fetch;
    expect(await tradingHistory.loadSessionDrawings('one & two')).toBe(json);
    json = '[]';
    expect(await tradingHistory.loadSessionDrawings('one & two')).toBe('[]');
    json = undefined;
    expect(await tradingHistory.loadSessionDrawings('other')).toBeUndefined();
    expect(paths).toEqual([
      '/api/history?resource=drawings&id=one%20%26%20two',
      '/api/history?resource=drawings&id=one%20%26%20two',
      '/api/history?resource=drawings&id=other',
    ]);
  });

  test('serializes edits within a session and loads only after its latest queued save', async () => {
    let releaseFirst: () => void = () => {};
    let firstStarted: () => void = () => {};
    const waiting = new Promise<void>((resolve) => {
      releaseFirst = resolve;
    });
    const started = new Promise<void>((resolve) => {
      firstStarted = resolve;
    });
    const requests: string[] = [];
    const stored = new Map<string, string>();
    globalThis.fetch = (async (
      input: string | URL | Request,
      init?: RequestInit,
    ) => {
      if (init?.method === 'POST') {
        const { action, args } = JSON.parse(String(init.body));
        expect(action).toBe('saveSessionDrawings');
        const [sessionId, json] = args as [string, string];
        requests.push(`save:${sessionId}:${json}`);
        if (sessionId === 'first' && json === 'old') {
          firstStarted();
          await waiting;
        }
        stored.set(sessionId, json);
        return Response.json(null);
      }
      const sessionId = new URL(
        String(input),
        'http://localhost',
      ).searchParams.get('id') as string;
      requests.push(`load:${sessionId}`);
      return Response.json({ json: stored.get(sessionId) });
    }) as unknown as typeof fetch;
    const first = tradingHistory.saveSessionDrawings('first', 'old');
    await started;
    const second = tradingHistory.saveSessionDrawings('first', 'new');
    const load = tradingHistory.loadSessionDrawings('first');
    try {
      await tradingHistory.saveSessionDrawings('second', 'independent');
      expect(requests).toEqual(['save:first:old', 'save:second:independent']);
    } finally {
      releaseFirst();
    }
    await Promise.all([first, second]);
    expect(await load).toBe('new');
    expect(requests).toEqual([
      'save:first:old',
      'save:second:independent',
      'save:first:new',
      'load:first',
    ]);
  });

  test('surfaces a failed drawing save to its caller and pending load, then permits a later retry', async () => {
    let releaseFailed: () => void = () => {};
    let writeStarted: () => void = () => {};
    const waiting = new Promise<void>((resolve) => {
      releaseFailed = resolve;
    });
    const started = new Promise<void>((resolve) => {
      writeStarted = resolve;
    });
    let fail = true;
    const requests: string[] = [];
    globalThis.fetch = (async (
      _input: string | URL | Request,
      init?: RequestInit,
    ) => {
      requests.push(init?.method ?? 'GET');
      if (init?.method === 'POST' && fail) {
        writeStarted();
        await waiting;
        return Response.json(
          { message: 'Рисунки не сохранены.' },
          { status: 503 },
        );
      }
      return Response.json(init?.method === 'POST' ? null : { json: '[]' });
    }) as unknown as typeof fetch;
    const save = tradingHistory.saveSessionDrawings('failed-drawings', 'old');
    const saveFailure = save.catch((cause: unknown) => cause);
    await started;
    const load = tradingHistory.loadSessionDrawings('failed-drawings');
    const loadFailure = load.catch((cause: unknown) => cause);
    releaseFailed();
    for (const cause of await Promise.all([saveFailure, loadFailure]))
      expect(cause).toMatchObject({ message: 'Рисунки не сохранены.' });
    expect(requests).toEqual(['POST']);
    fail = false;
    await tradingHistory.saveSessionDrawings('failed-drawings', '[]');
    expect(await tradingHistory.loadSessionDrawings('failed-drawings')).toBe(
      '[]',
    );
    expect(requests).toEqual(['POST', 'POST', 'GET']);
  });

  test('continues an already queued edit after an earlier save fails', async () => {
    let releaseFirst: () => void = () => {};
    let firstStarted: () => void = () => {};
    const waiting = new Promise<void>((resolve) => {
      releaseFirst = resolve;
    });
    const started = new Promise<void>((resolve) => {
      firstStarted = resolve;
    });
    const edits: string[] = [];
    globalThis.fetch = (async (
      _input: string | URL | Request,
      init?: RequestInit,
    ) => {
      const { args } = JSON.parse(String(init?.body));
      edits.push(args[1]);
      if (args[1] === 'old') {
        firstStarted();
        await waiting;
        return Response.json(
          { message: 'Первый запрос не сохранён.' },
          { status: 503 },
        );
      }
      return Response.json(null);
    }) as unknown as typeof fetch;
    const first = tradingHistory
      .saveSessionDrawings('queued-retry', 'old')
      .catch((cause: unknown) => cause);
    await started;
    const later = tradingHistory.saveSessionDrawings('queued-retry', 'new');
    releaseFirst();
    expect(await first).toMatchObject({
      message: 'Первый запрос не сохранён.',
    });
    await later;
    expect(edits).toEqual(['old', 'new']);
  });

  const recovery: SessionRecovery = {
    source: 'history',
    tradeCount: 1,
    saved: buildRecoveredSimulation({
      session: {
        id: trade.sessionId,
        instrumentId: trade.instrumentId,
        datasetId: 'csv',
        ticker: trade.ticker,
        startedAt: 1000,
        simulationStartTime: 1,
        initialBalance: 1000,
        balance: 1001,
        totalProfit: 1,
        tradeCount: 1,
      },
      instrument: {
        id: trade.instrumentId,
        datasetId: 'csv',
        ticker: trade.ticker,
        fileName: 'gold.csv',
        fileSize: 100,
        rowCount: 1000,
        firstTime: 1,
        lastTime: 1000,
        pointSize: 1,
        createdAt: 1,
      },
      trades: [trade],
      balanceHistory: [balance],
      savedAt: 1,
    }),
  };

  test('previews recovery with a read-only request before any confirmation', async () => {
    const requests: {
      path: string;
      method: string;
      body: BodyInit | null | undefined;
    }[] = [];
    globalThis.fetch = (async (
      input: string | URL | Request,
      init?: RequestInit,
    ) => {
      requests.push({
        path: String(input),
        method: init?.method ?? 'GET',
        body: init?.body,
      });
      return Response.json(recovery);
    }) as unknown as typeof fetch;
    expect(await tradingHistory.previewRecovery(trade.sessionId)).toEqual(
      recovery,
    );
    expect(requests).toEqual([
      {
        path: '/api/history?resource=recovery&id=session',
        method: 'GET',
        body: undefined,
      },
    ]);
  });

  test('confirms recovery with only session identity and the previewed history version', async () => {
    let payload: unknown;
    globalThis.fetch = (async (
      _input: string | URL | Request,
      init?: RequestInit,
    ) => {
      payload = JSON.parse(String(init?.body));
      return Response.json(recovery);
    }) as unknown as typeof fetch;
    expect(
      await tradingHistory.recoverSession(trade.sessionId, recovery),
    ).toEqual(recovery);
    expect(payload).toEqual({
      action: 'recoverSession',
      args: [trade.sessionId, { time: 2, balance: 1001, tradeCount: 1 }],
    });
  });

  test('retains a server recovery conflict as a visible error', async () => {
    globalThis.fetch = (async () =>
      Response.json(
        { message: 'История сессии изменилась.' },
        { status: 409 },
      )) as unknown as typeof fetch;
    await expect(
      tradingHistory.recoverSession(trade.sessionId, recovery),
    ).rejects.toThrow('История сессии изменилась.');
  });

  test('shares a paginated subscription and refreshes after a successful mutation', async () => {
    let state = 1;
    const requests: string[] = [];
    globalThis.fetch = (async (
      input: string | URL | Request,
      init?: RequestInit,
    ) => {
      const path = String(input);
      requests.push(`${init?.method ?? 'GET'} ${path}`);
      if (init?.method === 'POST') {
        state = 2;
        return Response.json(null);
      }
      const cursor = new URL(path, 'http://localhost').searchParams.get(
        'cursor',
      );
      return Response.json(
        cursor
          ? { items: [{ id: 'second', state }] }
          : { items: [{ id: 'first', state }], nextCursor: '200' },
      );
    }) as unknown as typeof fetch;
    let firstReady: () => void = () => {};
    let changed: () => void = () => {};
    const initial = new Promise<void>((resolve) => {
      firstReady = resolve;
    });
    const updated = new Promise<void>((resolve) => {
      changed = resolve;
    });
    const updates: unknown[][] = [];
    const stop = tradingHistory.watchSessions(
      (items) => {
        updates.push(items);
        if (updates.length === 1) firstReady();
        else changed();
      },
      (cause) => {
        throw cause;
      },
    );
    const stopSecond = tradingHistory.watchSessions(
      () => {},
      (cause) => {
        throw cause;
      },
    );
    try {
      await initial;
      expect(requests).toHaveLength(2);
      expect(updates[0]).toEqual([
        { id: 'first', state: 1 },
        { id: 'second', state: 1 },
      ]);
      await tradingHistory.deleteSession('session');
      await updated;
      expect(updates.at(-1)).toEqual([
        { id: 'first', state: 2 },
        { id: 'second', state: 2 },
      ]);
      expect(
        requests.filter((request) => request.startsWith('GET')),
      ).toHaveLength(4);
    } finally {
      stop();
      stopSecond();
    }
  });

  test('aborts a pending read when the last subscription leaves', async () => {
    let captured: AbortSignal | null | undefined;
    globalThis.fetch = ((_input: string | URL | Request, init?: RequestInit) =>
      new Promise<Response>((_resolve, reject) => {
        captured = init?.signal;
        captured?.addEventListener('abort', () => reject(captured?.reason), {
          once: true,
        });
      })) as unknown as typeof fetch;
    const errors: unknown[] = [];
    const stop = tradingHistory.watchTrades(
      'session',
      () => {},
      (cause) => errors.push(cause),
    );
    stop();
    await Promise.resolve();
    expect(captured?.aborted).toBe(true);
    expect(errors).toEqual([]);
  });

  test('uploads a binary attachment in bounded parts before confirming metadata', async () => {
    const parts: { part: number; bytes: number; uploadId: string | null }[] =
      [];
    let confirmation:
      | { action: string; args: [ClosedTrade, BalanceHistoryEntry] }
      | undefined;
    globalThis.fetch = (async (
      input: string | URL | Request,
      init?: RequestInit,
    ) => {
      const url = new URL(String(input), 'http://localhost');
      if (url.pathname.startsWith('/api/history/photos/')) {
        const body = init?.body;
        if (!(body instanceof Blob))
          throw new Error('Expected a binary photo part.');
        parts.push({
          part: Number(url.searchParams.get('part')),
          bytes: body.size,
          uploadId: url.searchParams.get('uploadId'),
        });
      } else confirmation = JSON.parse(String(init?.body));
      return Response.json(null);
    }) as unknown as typeof fetch;
    await tradingHistory.saveClosedTrade(
      {
        ...trade,
        photo: {
          name: 'chart.png',
          blob: new Blob([new Uint8Array(1600000)], { type: 'image/png' }),
        },
      },
      balance,
    );
    expect(parts.map((part) => part.part)).toEqual([0, 1, 2]);
    expect(parts.every((part) => part.bytes <= 750 * 1024)).toBe(true);
    expect(parts.reduce((sum, part) => sum + part.bytes, 0)).toBe(1600000);
    expect(new Set(parts.map((part) => part.uploadId)).size).toBe(1);
    expect(confirmation?.action).toBe('saveClosedTrade');
    expect(confirmation?.args[0].photo).toEqual({
      name: 'chart.png',
      url: '/api/history/photos/trade%20one',
    });
    expect(confirmation?.args[1]).toEqual(balance);
  });

  test('does not confirm a trade when a photo part failed', async () => {
    const requests: string[] = [];
    globalThis.fetch = (async (input: string | URL | Request) => {
      const path = String(input);
      requests.push(path);
      return path.includes('part=1&')
        ? Response.json({ message: 'Фото не сохранено.' }, { status: 503 })
        : Response.json(null);
    }) as unknown as typeof fetch;
    await expect(
      tradingHistory.saveClosedTrade(
        {
          ...trade,
          photo: {
            name: 'chart.png',
            blob: new Blob([new Uint8Array(1600000)], { type: 'image/png' }),
          },
        },
        balance,
      ),
    ).rejects.toThrow('Фото не сохранено.');
    expect(requests).toHaveLength(2);
    expect(
      requests.every((path) => path.startsWith('/api/history/photos/')),
    ).toBe(true);
  });

  test('loads a full checkpoint only by ID and treats a missing one as absent', async () => {
    const paths: string[] = [];
    globalThis.fetch = (async (input: string | URL | Request) => {
      paths.push(String(input));
      return Response.json(null);
    }) as unknown as typeof fetch;
    expect(
      await tradingHistory.getSavedSimulation('one & two'),
    ).toBeUndefined();
    expect(paths).toEqual([
      '/api/history?resource=checkpoint&id=one%20%26%20two',
    ]);
  });

  test('edits review fields without resending execution data or reuploading an existing photo', async () => {
    const requests: { path: string; payload: unknown }[] = [];
    globalThis.fetch = (async (
      input: string | URL | Request,
      init?: RequestInit,
    ) => {
      requests.push({
        path: String(input),
        payload: JSON.parse(String(init?.body)),
      });
      return Response.json(null);
    }) as unknown as typeof fetch;
    await tradingHistory.updateClosedTradeReview(
      trade.sessionId,
      trade.id,
      {
        setup: 'Пробой',
        removed: 'Старое значение',
      },
      {
        hesitated: true,
        comment: 'Проверил вход\nПовторно',
        photo: { name: 'original.png', url: '/api/history/photos/trade%20one' },
      },
    );
    expect(requests).toEqual([
      {
        path: '/api/history',
        payload: {
          action: 'updateClosedTradeReview',
          args: [
            trade.sessionId,
            trade.id,
            { setup: 'Пробой', removed: 'Старое значение' },
            {
              hesitated: true,
              comment: 'Проверил вход\nПовторно',
              photo: { mode: 'keep' },
            },
          ],
        },
      },
    ]);
  });

  test('explicitly clears an empty selection, comment and removed photo', async () => {
    let payload: unknown;
    globalThis.fetch = (async (
      _input: string | URL | Request,
      init?: RequestInit,
    ) => {
      payload = JSON.parse(String(init?.body));
      return Response.json(null);
    }) as unknown as typeof fetch;
    await tradingHistory.updateClosedTradeReview(
      trade.sessionId,
      trade.id,
      { setup: '' },
      { hesitated: false },
    );
    expect(payload).toEqual({
      action: 'updateClosedTradeReview',
      args: [
        trade.sessionId,
        trade.id,
        { setup: '' },
        { hesitated: false, comment: '', photo: { mode: 'remove' } },
      ],
    });
  });

  test.each([false, true])(
    'stages replacement photo parts and cleans up a failed confirmation: %s',
    async (failConfirmation) => {
      const parts: {
        uploadId: string;
        draft: string | null;
        bytes: number;
      }[] = [];
      const cleanup: string[] = [];
      let confirmation:
        | {
            action: string;
            args: [
              string,
              string,
              unknown,
              { photo: { mode: string; uploadId: string } },
            ];
          }
        | undefined;
      globalThis.fetch = (async (
        input: string | URL | Request,
        init?: RequestInit,
      ) => {
        const url = new URL(String(input), 'http://localhost');
        if (url.pathname === '/api/history') {
          confirmation = JSON.parse(String(init?.body));
          return failConfirmation
            ? Response.json(
                { message: 'Сохранение не выполнено.' },
                { status: 409 },
              )
            : Response.json(null);
        }
        if (init?.method === 'DELETE') {
          cleanup.push(
            `${url.searchParams.get('draft')}:${url.searchParams.get('uploadId')}`,
          );
          return Response.json(null);
        }
        const body = init?.body;
        if (!(body instanceof Blob))
          throw new Error('Expected binary photo part.');
        const uploadId = url.searchParams.get('uploadId');
        if (!uploadId) throw new Error('Expected photo upload ID.');
        parts.push({
          uploadId,
          draft: url.searchParams.get('draft'),
          bytes: body.size,
        });
        return Response.json(null);
      }) as unknown as typeof fetch;
      const update = tradingHistory.updateClosedTradeReview(
        trade.sessionId,
        trade.id,
        {},
        {
          photo: {
            name: 'replacement.png',
            blob: new Blob([new Uint8Array(1_600_000)], { type: 'image/png' }),
          },
        },
      );
      if (failConfirmation)
        await expect(update).rejects.toThrow('Сохранение не выполнено.');
      else await update;
      expect(parts).toHaveLength(3);
      expect(
        parts.every((part) => part.draft === '1' && part.bytes <= 750 * 1024),
      ).toBe(true);
      expect(parts.reduce((sum, part) => sum + part.bytes, 0)).toBe(1_600_000);
      expect(new Set(parts.map((part) => part.uploadId)).size).toBe(1);
      expect(confirmation?.action).toBe('updateClosedTradeReview');
      expect(confirmation?.args[3].photo).toEqual({
        mode: 'replace',
        uploadId: parts[0].uploadId,
      });
      expect(cleanup).toEqual(
        failConfirmation ? [`1:${parts[0].uploadId}`] : [],
      );
    },
  );
});
