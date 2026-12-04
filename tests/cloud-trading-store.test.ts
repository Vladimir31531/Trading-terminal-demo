import { afterAll, beforeAll, describe, expect, test } from 'bun:test';
import { SQL } from 'bun';
import {
  handleHistory,
  PostgresTradingStore,
} from '../server/cloud/trading-store';
import { HttpError } from '../server/http-error';
import type { SavedSimulation } from '../src/domain/saved-simulation';
import type {
  BalanceHistoryEntry,
  ClosedTrade,
  PendingTradeReview,
  TradingSession,
} from '../src/domain/trading';

const session: TradingSession = {
  id: 'session',
  instrumentId: 'gold',
  datasetId: 'csv',
  ticker: 'XAU/USD',
  startedAt: 100_000,
  tradeCount: 0,
  totalProfit: 0,
  initialBalance: 1000,
  balance: 1000,
  simulationStartTime: 100,
};

function review(ticket = 1, profit = 5): PendingTradeReview {
  const trade: ClosedTrade = {
    id: `trade-${ticket}`,
    orderId: `order-${ticket}`,
    sessionId: session.id,
    ticket,
    instrumentId: session.instrumentId,
    ticker: session.ticker,
    side: 'buy',
    kind: 'market',
    volume: 0.01,
    entryPrice: 4000,
    exitPrice: 4001,
    openedAt: 110 + ticket,
    closedAt: 120 + ticket,
    profit,
    closeReason: 'manual',
  };
  return {
    trade,
    balanceEntry: {
      id: `entry-${ticket}`,
      sessionId: session.id,
      sequence: ticket,
      time: trade.closedAt,
      kind: 'trade',
      change: profit,
      balance: 1000 + profit,
      tradeId: trade.id,
    },
  };
}

function checkpoint(balance = 1000): SavedSimulation {
  return {
    sessionId: session.id,
    instrument: {
      id: 'gold',
      datasetId: 'csv',
      ticker: 'XAU/USD',
      fileName: 'gold.csv',
      fileSize: 1,
      rowCount: 1000,
      firstTime: 100,
      lastTime: 1000,
      createdAt: 1,
      pointSize: 0.001,
    },
    settings: { startTime: 100, endTime: 1000, speed: 1 },
    replay: { time: 121, speed: 1, delivered: true, budget: 0 },
    trading: {
      snapshot: {
        sessionId: session.id,
        currentTime: 121,
        balance,
        orders: [],
        markers: [],
        finished: false,
      },
      pointValuePer001: 1,
      nextTicket: 3,
      balanceSequence: 2,
    },
    timeframe: '1m',
    tradeVolume: '0.01',
    savedAt: 1,
  };
}

const forbiddenQuery = () => {
  throw new Error('Validation reached the database.');
};
const disconnected = Object.assign(forbiddenQuery, {
  begin: async (run: (sql: SQL) => Promise<unknown>) =>
    run(disconnected as unknown as SQL),
}) as unknown as SQL;

function post(action: string, args: unknown[]): Request {
  return new Request('https://terminal.example/api/history', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ action, args }),
  });
}

describe('cloud trading history request validation', () => {
  test('requires a server-resolved owner', async () => {
    await expect(
      handleHistory(
        new Request('https://terminal.example/api/history'),
        disconnected,
        '',
      ),
    ).rejects.toMatchObject({ status: 401 });
  });

  test('rejects unsupported methods, resources, actions and malformed JSON before SQL', async () => {
    for (const request of [
      new Request('https://terminal.example/api/history', { method: 'DELETE' }),
      new Request('https://terminal.example/api/history?resource=other'),
      post('dropDatabase', []),
      new Request('https://terminal.example/api/history', {
        method: 'POST',
        body: '{',
      }),
    ])
      await expect(
        handleHistory(request, disconnected, 'owner'),
      ).rejects.toBeInstanceOf(HttpError);
  });

  test('rejects unbounded or invalid cursors and missing scoped IDs', async () => {
    for (const path of [
      '?cursor=-1',
      '?cursor=Infinity',
      '?cursor=9007199254740993',
      '?resource=trades',
      '?resource=checkpoint',
    ])
      await expect(
        handleHistory(
          new Request(`https://terminal.example/api/history${path}`),
          disconnected,
          'owner',
        ),
      ).rejects.toMatchObject({ status: 400 });
  });

  test('rejects invalid balances and stage execution/entry mismatches', async () => {
    await expect(
      handleHistory(
        post('startSession', [{ ...session, initialBalance: 0 }]),
        disconnected,
        'owner',
      ),
    ).rejects.toMatchObject({ status: 400 });
    const pending = review();
    await expect(
      handleHistory(
        post('stageClosedTrade', [
          {
            ...pending,
            balanceEntry: { ...pending.balanceEntry, change: 999 },
          },
        ]),
        disconnected,
        'owner',
      ),
    ).rejects.toMatchObject({ status: 400 });
    await expect(
      handleHistory(
        post('saveClosedTrade', [
          { ...pending.trade, volume: -1 },
          pending.balanceEntry,
        ]),
        disconnected,
        'owner',
      ),
    ).rejects.toMatchObject({ status: 400 });
  });

  test('rejects corrupt saved orders and checkpoint time mismatches', async () => {
    const saved = checkpoint();
    await expect(
      handleHistory(
        post('saveSimulation', [
          { ...saved, replay: { ...saved.replay, time: 120 } },
        ]),
        disconnected,
        'owner',
      ),
    ).rejects.toMatchObject({ status: 400 });
    await expect(
      handleHistory(
        post('saveSimulation', [
          {
            ...saved,
            trading: {
              ...saved.trading,
              snapshot: { ...saved.trading.snapshot, orders: [{}] },
            },
          },
        ]),
        disconnected,
        'owner',
      ),
    ).rejects.toMatchObject({ status: 400 });
  });

  test('rejects oversized migration batches and JSON requests', async () => {
    await expect(
      handleHistory(
        post('importLegacy', [
          { table: 'sessions', records: Array(201).fill(session) },
        ]),
        disconnected,
        'owner',
      ),
    ).rejects.toMatchObject({ status: 400 });
    await expect(
      handleHistory(
        post('startSession', [
          { ...session, ticker: 'x'.repeat(3 * 1024 * 1024) },
        ]),
        disconnected,
        'owner',
      ),
    ).rejects.toMatchObject({ status: 413 });
  });

  test('validates every legacy preflight table and its batch limit before SQL', async () => {
    const store = new PostgresTradingStore(disconnected, 'owner');
    const pending = review();
    for (const batch of [
      { table: 'unknown', records: [] },
      { table: 'sessions', records: Array(201).fill(session) },
      { table: 'sessions', records: [{ ...session, tradeCount: -1 }] },
      { table: 'trades', records: [{ ...pending.trade, volume: 0 }] },
      {
        table: 'balanceHistory',
        records: [{ ...pending.balanceEntry, sequence: -1 }],
      },
      {
        table: 'tradeCharacteristics',
        records: [{ id: 'setup', name: 'Setup', values: [], createdAt: 1 }],
      },
      {
        table: 'pendingTradeReviews',
        records: [
          {
            ...pending,
            balanceEntry: { ...pending.balanceEntry, change: 999 },
          },
        ],
      },
      {
        table: 'suspendedSimulations',
        records: [{ ...checkpoint(), savedAt: -1 }],
      },
    ])
      await expect(store.checkLegacy(batch)).rejects.toMatchObject({
        status: 400,
      });
  });

  test('returns an empty conflict report for an empty preflight request without SQL', async () => {
    const response = await handleHistory(
      post('checkLegacy', [{ table: 'sessions', records: [] }]),
      disconnected,
      'owner',
    );
    expect(response.ok).toBe(true);
    expect(await response.json()).toEqual({ conflicts: [] });
  });

  test('requires image metadata, bounded binary parts and upload identity', async () => {
    for (const query of [
      'part=0&parts=1&name=a.png&type=image/png',
      'part=2&parts=1&name=a.png&type=image/png&uploadId=one',
      'part=0&parts=1&name=a.txt&type=text/plain&uploadId=one',
    ])
      await expect(
        handleHistory(
          new Request(
            `https://terminal.example/api/history/photos/trade-1?${query}`,
            { method: 'POST', body: new Uint8Array([1]) },
          ),
          disconnected,
          'owner',
        ),
      ).rejects.toMatchObject({ status: 400 });
    await expect(
      handleHistory(
        new Request(
          'https://terminal.example/api/history/photos/trade-1?part=0&parts=1&name=a.png&type=image/png&uploadId=one',
          { method: 'POST', body: new Uint8Array(750 * 1024 + 1) },
        ),
        disconnected,
        'owner',
      ),
    ).rejects.toMatchObject({ status: 400 });
  });

  test('keeps normal staging and checkpoints free of unconfirmed review attachments', async () => {
    const pending = review();
    const withPhoto = {
      ...pending,
      trade: {
        ...pending.trade,
        photo: { name: 'chart.png', url: '/api/history/photos/trade-1' },
      },
    };
    await expect(
      handleHistory(
        post('stageClosedTrade', [withPhoto]),
        disconnected,
        'owner',
      ),
    ).rejects.toMatchObject({ status: 400 });
    const saved = checkpoint(1005);
    saved.trading.snapshot.pendingTradeReviews = [pending];
    await expect(
      handleHistory(post('saveSimulation', [saved]), disconnected, 'owner'),
    ).rejects.toMatchObject({ status: 400 });
    await expect(
      handleHistory(
        post('importLegacy', [
          {
            table: 'pendingTradeReviews',
            records: [
              {
                ...pending,
                trade: {
                  ...pending.trade,
                  photo: {
                    name: 'chart.png',
                    url: '/api/history/photos/another-trade',
                  },
                },
              },
            ],
          },
        ]),
        disconnected,
        'owner',
      ),
    ).rejects.toMatchObject({ status: 400 });
  });
});

const integration = process.env.CLOUD_TEST_DATABASE_URL
  ? describe
  : describe.skip;
integration('cloud trading history PostgreSQL transactions', () => {
  async function rejected(operation: Promise<unknown>): Promise<unknown> {
    try {
      await operation;
    } catch (cause) {
      return cause;
    }
    return undefined;
  }
  function expectConflict(
    result: { conflicts: { table: string; id: string; reason: string }[] },
    table: string,
    id: string,
  ): void {
    const conflict = result.conflicts.find(
      (item) => item.table === table && item.id === id,
    );
    expect(conflict).toBeDefined();
    expect(conflict?.reason.trim().length).toBeGreaterThan(0);
  }
  let sql: SQL;
  const owners: string[] = [];
  function client() {
    const owner = `test-history-${crypto.randomUUID()}`;
    owners.push(owner);
    return { owner, store: new PostgresTradingStore(sql, owner) };
  }
  beforeAll(async () => {
    sql = new SQL(process.env.CLOUD_TEST_DATABASE_URL as string, { max: 4 });
    await sql.unsafe(
      await Bun.file(
        new URL('../server/cloud/migrations/001-history.sql', import.meta.url),
      ).text(),
    );
  });
  afterAll(async () => {
    if (!sql) return;
    for (const owner of owners) {
      await sql`DELETE FROM terminal_sessions WHERE owner_id=${owner}`;
      await sql`DELETE FROM terminal_characteristics WHERE owner_id=${owner}`;
    }
    await sql.close();
  });

  test('preflights all six tables before their parent sessions exist without importing anything', async () => {
    const { store } = client();
    const pending = review();
    const saved = checkpoint(1005);
    saved.trading.snapshot.pendingTradeReviews = [pending];
    for (const batch of [
      { table: 'sessions', records: [session] },
      { table: 'trades', records: [pending.trade] },
      { table: 'balanceHistory', records: [pending.balanceEntry] },
      {
        table: 'tradeCharacteristics',
        records: [{ id: 'setup', name: 'Setup', values: ['A'], createdAt: 1 }],
      },
      { table: 'pendingTradeReviews', records: [pending] },
      { table: 'suspendedSimulations', records: [saved] },
    ])
      expect(await store.checkLegacy(batch)).toEqual({ conflicts: [] });

    expect(await store.getSession(session.id)).toBeUndefined();
    expect(await store.getSavedSimulation(session.id)).toBeUndefined();
    for (const resource of ['sessions', 'characteristics', 'reviews'])
      expect((await store.list(resource, undefined, null)).items).toEqual([]);
    for (const resource of ['trades', 'balance'])
      expect((await store.list(resource, session.id, null)).items).toEqual([]);
  });

  test('rejects a changed session ID atomically while permitting an exact retry', async () => {
    const { store } = client();
    const original = structuredClone(session);
    const retry = { table: 'sessions', records: [original] };
    await store.importLegacy(retry);
    expect(await store.checkLegacy(retry)).toEqual({ conflicts: [] });
    await store.importLegacy(retry);
    const batch = {
      table: 'sessions',
      records: [
        { ...session, id: 'new-session' },
        { ...session, datasetId: 'other-csv' },
      ],
    };
    expectConflict(await store.checkLegacy(batch), 'sessions', session.id);
    expect(await rejected(store.importLegacy(batch))).toMatchObject({
      status: 409,
    });
    expect(await store.getSession(session.id)).toEqual(original);
    expect(await store.getSession('new-session')).toBeUndefined();
  });

  test('serializes competing imports of the same session ID with different payloads', async () => {
    const { store } = client();
    const first = { ...session, datasetId: 'first-csv' };
    const second = { ...session, datasetId: 'second-csv' };
    const results = await Promise.allSettled([
      store.importLegacy({ table: 'sessions', records: [first] }),
      store.importLegacy({ table: 'sessions', records: [second] }),
    ]);
    expect(results.filter((item) => item.status === 'fulfilled')).toHaveLength(
      1,
    );
    const failure = results.find((item) => item.status === 'rejected');
    expect(failure).toMatchObject({ reason: { status: 409 } });
    const winner = results[0].status === 'fulfilled' ? first : second;
    expect(await store.getSession(session.id)).toEqual(winner);
  });

  test('preserves legacy extension fields and compares JSON object keys semantically', async () => {
    const { store } = client();
    await store.importLegacy({ table: 'sessions', records: [session] });
    const pending = {
      ...review(),
      legacy: { version: 1, note: 'keep' },
    };
    pending.trade.photo = {
      name: 'legacy.png',
      url: '/api/history/photos/trade-1',
      legacy: { width: 1, height: 2 },
    } as unknown as ClosedTrade['photo'];
    await store.importLegacy({
      table: 'pendingTradeReviews',
      records: [pending],
    });
    const retry = {
      ...pending,
      legacy: { note: 'keep', version: 1 },
    };
    expect(
      await store.checkLegacy({
        table: 'pendingTradeReviews',
        records: [retry],
      }),
    ).toEqual({ conflicts: [] });
    await store.importLegacy({
      table: 'pendingTradeReviews',
      records: [retry],
    });
    expect((await store.list('reviews', undefined, null)).items).toEqual([
      pending,
    ]);
  });

  test('rejects a changed trade ID without inserting other records from the same batch', async () => {
    const { store } = client();
    await store.importLegacy({ table: 'sessions', records: [session] });
    const original = review().trade;
    const retry = { table: 'trades', records: [original] };
    await store.importLegacy(retry);
    expect(await store.checkLegacy(retry)).toEqual({ conflicts: [] });
    await store.importLegacy(retry);
    const batch = {
      table: 'trades',
      records: [review(2).trade, { ...original, comment: 'Different history' }],
    };
    expectConflict(await store.checkLegacy(batch), 'trades', original.id);
    expect(await rejected(store.importLegacy(batch))).toMatchObject({
      status: 409,
    });
    expect((await store.list('trades', session.id, null)).items).toEqual([
      original,
    ]);
  });

  test('reports balance sequence and trade ID collisions instead of silently skipping them', async () => {
    const { store } = client();
    await store.importLegacy({ table: 'sessions', records: [session] });
    const original = review().balanceEntry;
    const retry = { table: 'balanceHistory', records: [original] };
    await store.importLegacy(retry);
    expect(await store.checkLegacy(retry)).toEqual({ conflicts: [] });
    await store.importLegacy(retry);
    for (const incoming of [
      { ...original, id: 'same-sequence', tradeId: 'different-trade' },
      { ...original, id: 'same-trade', sequence: 2 },
    ]) {
      const batch = { table: 'balanceHistory', records: [incoming] };
      expectConflict(await store.checkLegacy(batch), batch.table, incoming.id);
      expect(await rejected(store.importLegacy(batch))).toMatchObject({
        status: 409,
      });
    }
    expect((await store.list('balance', session.id, null)).items).toEqual([
      original,
    ]);
  });

  test('reports changed reviews and duplicate session sequences while preserving the pending execution', async () => {
    const { store } = client();
    await store.importLegacy({ table: 'sessions', records: [session] });
    const original = review();
    const retry = { table: 'pendingTradeReviews', records: [original] };
    await store.importLegacy(retry);
    expect(await store.checkLegacy(retry)).toEqual({ conflicts: [] });
    await store.importLegacy(retry);
    const second = review(2);
    for (const incoming of [
      { ...original, trade: { ...original.trade, comment: 'Changed review' } },
      {
        ...second,
        balanceEntry: { ...second.balanceEntry, sequence: 1 },
      },
    ]) {
      const batch = { table: 'pendingTradeReviews', records: [incoming] };
      expectConflict(
        await store.checkLegacy(batch),
        batch.table,
        incoming.trade.id,
      );
      expect(await rejected(store.importLegacy(batch))).toMatchObject({
        status: 409,
      });
    }
    expect((await store.list('reviews', undefined, null)).items).toEqual([
      original,
    ]);
  });

  test('does not restore a pending review for an already confirmed trade', async () => {
    const { store } = client();
    await store.startSession({ ...session });
    const pending = review();
    await store.stageClosedTrade(pending);
    await store.saveClosedTrade(pending.trade, pending.balanceEntry);
    const batch = { table: 'pendingTradeReviews', records: [pending] };
    expectConflict(
      await store.checkLegacy(batch),
      batch.table,
      pending.trade.id,
    );
    expect(await rejected(store.importLegacy(batch))).toMatchObject({
      status: 409,
    });
    expect((await store.list('reviews', undefined, null)).items).toEqual([]);
    expect((await store.list('trades', session.id, null)).items).toHaveLength(
      1,
    );
    expect((await store.getSession(session.id))?.balance).toBe(1005);
  });

  test('reports saved simulation conflicts with finished sessions and different instrument bindings', async () => {
    for (const mismatch of ['finished', 'instrument', 'dataset'] as const) {
      const { store } = client();
      const original =
        mismatch === 'finished' ? { ...session, endedAt: 150000 } : session;
      await store.importLegacy({ table: 'sessions', records: [original] });
      const incoming = checkpoint();
      if (mismatch === 'instrument') incoming.instrument.id = 'other-gold';
      if (mismatch === 'dataset') incoming.instrument.datasetId = 'other-csv';
      const batch = { table: 'suspendedSimulations', records: [incoming] };
      expectConflict(await store.checkLegacy(batch), batch.table, session.id);
      expect(await rejected(store.importLegacy(batch))).toMatchObject({
        status: 409,
      });
      expect(await store.getSavedSimulation(session.id)).toBeUndefined();
      expect(await store.getSession(session.id)).toEqual(original);
    }
  });

  test('permits an identical saved simulation retry and rejects a different version', async () => {
    const { store } = client();
    await store.importLegacy({ table: 'sessions', records: [session] });
    const original = checkpoint();
    const retry = { table: 'suspendedSimulations', records: [original] };
    await store.importLegacy(retry);
    expect(await store.checkLegacy(retry)).toEqual({ conflicts: [] });
    await store.importLegacy(retry);
    const batch = {
      table: 'suspendedSimulations',
      records: [{ ...original, savedAt: 2, drawings: 'Different drawings' }],
    };
    expectConflict(await store.checkLegacy(batch), batch.table, session.id);
    expect(await rejected(store.importLegacy(batch))).toMatchObject({
      status: 409,
    });
    expect(await store.getSavedSimulation(session.id)).toEqual(original);
  });

  test('reports a saved simulation containing an already confirmed pending trade', async () => {
    const { store } = client();
    await store.startSession({ ...session });
    const pending = review();
    await store.stageClosedTrade(pending);
    await store.saveClosedTrade(pending.trade, pending.balanceEntry);
    const saved = checkpoint(1005);
    saved.trading.snapshot.pendingTradeReviews = [pending];
    const batch = { table: 'suspendedSimulations', records: [saved] };
    expectConflict(await store.checkLegacy(batch), batch.table, session.id);
    expect(await rejected(store.importLegacy(batch))).toMatchObject({
      status: 409,
    });
    expect(await store.getSavedSimulation(session.id)).toBeUndefined();
    expect((await store.list('reviews', undefined, null)).items).toEqual([]);
  });

  test('retries start/stage/confirm without duplicating balance and preserves staged execution', async () => {
    const { store } = client();
    await Promise.all([
      store.startSession({ ...session }),
      store.startSession({ ...session }),
    ]);
    const pending = review();
    await Promise.all([
      store.stageClosedTrade(pending),
      store.stageClosedTrade(pending),
    ]);
    const changed = {
      ...pending.trade,
      profit: 999,
      entryPrice: 1,
      comment: 'Reviewed',
      hesitated: false,
    };
    await Promise.all([
      store.saveClosedTrade(changed, pending.balanceEntry),
      store.saveClosedTrade(changed, pending.balanceEntry),
    ]);
    expect(await store.getSession(session.id)).toMatchObject({
      tradeCount: 1,
      totalProfit: 5,
      balance: 1005,
    });
    expect((await store.list('trades', session.id, null)).items).toMatchObject([
      { profit: 5, entryPrice: 4000, comment: 'Reviewed', hesitated: false },
    ]);
    expect((await store.list('balance', session.id, null)).items).toHaveLength(
      2,
    );
    expect((await store.list('reviews', undefined, null)).items).toHaveLength(
      0,
    );
  });

  test('allows final review after session finish and isolates identical IDs by owner', async () => {
    const first = client();
    const second = client();
    await first.store.startSession({ ...session });
    await second.store.startSession({ ...session });
    const pending = review();
    await first.store.stageClosedTrade(pending);
    await first.store.finishSession(session.id, 150000);
    await first.store.saveClosedTrade(pending.trade, pending.balanceEntry);
    expect((await first.store.getSession(session.id))?.tradeCount).toBe(1);
    expect((await second.store.getSession(session.id))?.tradeCount).toBe(0);
    expect((await second.store.list('trades', session.id, null)).items).toEqual(
      [],
    );
    await second.store.deleteSession(session.id);
    expect(await first.store.getSession(session.id)).toBeDefined();
  });

  test('only one device can claim a saved version', async () => {
    const { store } = client();
    await store.startSession({ ...session });
    await store.saveSimulation(checkpoint());
    expect((await store.list('checkpoints', undefined, null)).items).toEqual([
      {
        sessionId: session.id,
        instrument: { id: 'gold', ticker: 'XAU/USD', datasetId: 'csv' },
        replay: { time: 121 },
        savedAt: 1,
      },
    ]);
    expect((await store.getSavedSimulation(session.id))?.trading).toBeDefined();
    const claims = await Promise.allSettled([
      store.claimSavedSimulation(session.id, 1),
      store.claimSavedSimulation(session.id, 1),
    ]);
    expect(claims.filter((item) => item.status === 'fulfilled')).toHaveLength(
      1,
    );
    expect(claims.filter((item) => item.status === 'rejected')).toHaveLength(1);
    expect(await store.getSavedSimulation(session.id)).toBeUndefined();
  });

  test('removes a trade from totals, subsequent balances, pending review and checkpoint', async () => {
    const { store } = client();
    await store.startSession({ ...session });
    for (const pending of [review(1, 5), review(2, -2)]) {
      await store.stageClosedTrade(pending);
      await store.saveClosedTrade(pending.trade, pending.balanceEntry);
    }
    const saved = checkpoint(1003);
    saved.replay.time = 122;
    saved.trading.snapshot.currentTime = 122;
    saved.trading.snapshot.markers = [
      {
        id: 'open1',
        orderId: 'order-1',
        phase: 'open',
        side: 'buy',
        time: 111,
        price: 4000,
      },
      {
        id: 'close1',
        orderId: 'order-1',
        phase: 'close',
        side: 'buy',
        time: 121,
        price: 4001,
      },
    ];
    await store.saveSimulation(saved);
    await store.stageClosedTrade(review(3, 7));
    expect(await store.deleteClosedTrade(session.id, 'trade-1')).toMatchObject({
      id: 'trade-1',
    });
    expect(await store.getSession(session.id)).toMatchObject({
      tradeCount: 1,
      totalProfit: -2,
      balance: 998,
    });
    expect((await store.list('balance', session.id, null)).items).toMatchObject(
      [{ balance: 1000 }, { balance: 998 }],
    );
    expect((await store.list('reviews', undefined, null)).items).toMatchObject([
      { balanceEntry: { balance: 1005 } },
    ]);
    expect(
      (await store.getSavedSimulation(session.id))?.trading.snapshot,
    ).toMatchObject({ balance: 998, markers: [] });
    expect(
      await rejected(store.claimSavedSimulation(session.id, 1)),
    ).toMatchObject({ status: 409 });
    expect(
      await rejected(
        store.saveClosedTrade(review(1, 5).trade, review(1, 5).balanceEntry),
      ),
    ).toMatchObject({ status: 409 });
  });

  test('transfers legacy history idempotently and streams replaced photo parts privately', async () => {
    const { store, owner } = client();
    const legacySession = {
      ...session,
      initialBalance: undefined,
      balance: undefined,
      tradeCount: 1,
      totalProfit: 5,
    };
    const pending = review();
    for (let run = 0; run < 2; run++) {
      await store.importLegacy({ table: 'sessions', records: [legacySession] });
      await store.importLegacy({ table: 'trades', records: [pending.trade] });
      await store.importLegacy({
        table: 'balanceHistory',
        records: [pending.balanceEntry],
      });
    }
    expect((await store.list('sessions', undefined, null)).items).toHaveLength(
      1,
    );
    expect((await store.list('trades', session.id, null)).items).toHaveLength(
      1,
    );
    expect((await store.list('balance', session.id, null)).items).toHaveLength(
      1,
    );
    const second = review(2);
    await store.stageClosedTrade(second);
    const upload = async (
      part: number,
      parts: number,
      uploadId: string,
      data: number[],
    ) =>
      handleHistory(
        new Request(
          `https://terminal.example/api/history/photos/trade-2?part=${part}&parts=${parts}&name=clipboard.png&type=image/png&uploadId=${uploadId}`,
          { method: 'POST', body: new Uint8Array(data) },
        ),
        sql,
        owner,
      );
    await upload(0, 1, 'old', [1]);
    await upload(0, 2, 'new', [2, 3]);
    expect(
      await rejected(store.getPhoto('trade-2', new AbortController().signal)),
    ).toMatchObject({ status: 404 });
    expect(await upload(0, 1, 'old', [1])).toBeInstanceOf(Response);
    await upload(0, 2, 'newer', [2, 3]);
    await upload(1, 2, 'newer', [4, 5]);
    const photo = await store.getPhoto('trade-2', new AbortController().signal);
    expect(photo.headers.get('Cache-Control')).toBe('private, no-store');
    expect([...new Uint8Array(await photo.arrayBuffer())]).toEqual([
      2, 3, 4, 5,
    ]);
    const other = client();
    expect(
      await rejected(
        other.store.getPhoto('trade-2', new AbortController().signal),
      ),
    ).toMatchObject({ status: 404 });
    const trade = {
      ...second.trade,
      photo: { name: 'clipboard.png', url: '/api/history/photos/trade-2' },
    } as unknown as ClosedTrade;
    await store.saveClosedTrade(trade, second.balanceEntry);
    await upload(0, 2, 'retry-import', [99]);
    await upload(1, 2, 'retry-import', [98]);
    const preserved = await store.getPhoto(
      'trade-2',
      new AbortController().signal,
    );
    expect([...new Uint8Array(await preserved.arrayBuffer())]).toEqual([
      2, 3, 4, 5,
    ]);
    await store.deleteClosedTrade(session.id, trade.id);
    expect(
      await rejected(store.getPhoto('trade-2', new AbortController().signal)),
    ).toMatchObject({ status: 404 });
  });

  test('restores legacy pending reviews and checkpoint attachments, then removes a confirmed review from both', async () => {
    const { store, owner } = client();
    const photo = { name: 'legacy.png', url: '/api/history/photos/trade-1' };
    const pending = {
      ...review(),
      trade: { ...review().trade, photo },
    } as PendingTradeReview;
    const saved = checkpoint(1005);
    saved.trading.snapshot.pendingTradeReviews = [pending];
    saved.drawings = '{"drawings":[]}';
    await store.importLegacy({ table: 'sessions', records: [session] });
    const initial: BalanceHistoryEntry = {
      id: 'initial',
      sessionId: session.id,
      sequence: 0,
      time: 100,
      kind: 'initial',
      change: 1000,
      balance: 1000,
    };
    await store.importLegacy({ table: 'balanceHistory', records: [initial] });
    expect(
      await rejected(
        store.importLegacy({
          table: 'suspendedSimulations',
          records: [structuredClone(saved)],
        }),
      ),
    ).toMatchObject({ status: 400 });
    await store.importLegacy({
      table: 'pendingTradeReviews',
      records: [pending],
    });
    await store.importLegacy({
      table: 'suspendedSimulations',
      records: [saved],
    });
    await store.importLegacy({
      table: 'suspendedSimulations',
      records: [saved],
    });
    expect((await store.list('reviews', undefined, null)).items).toEqual([
      pending,
    ]);
    expect(await store.getSavedSimulation(session.id)).toEqual(saved);
    await handleHistory(
      new Request(
        'https://terminal.example/api/history/photos/trade-1?part=0&parts=1&name=legacy.png&type=image/png&uploadId=legacy-one',
        { method: 'POST', body: new Uint8Array([137, 80, 78, 71]) },
      ),
      sql,
      owner,
    );
    const image = await store.getPhoto('trade-1', new AbortController().signal);
    expect([...new Uint8Array(await image.arrayBuffer())]).toEqual([
      137, 80, 78, 71,
    ]);
    await store.saveClosedTrade(
      { ...pending.trade, comment: 'Review restored', hesitated: true },
      pending.balanceEntry,
    );
    expect(await store.getSession(session.id)).toMatchObject({
      tradeCount: 1,
      balance: 1005,
      totalProfit: 5,
    });
    const restored = await store.getSavedSimulation(session.id);
    expect(restored?.trading.snapshot.pendingTradeReviews).toEqual([]);
    expect(restored?.drawings).toBe(saved.drawings);
    expect(restored?.savedAt).toBeGreaterThan(saved.savedAt);
    expect((await store.list('trades', session.id, null)).items).toMatchObject([
      { id: 'trade-1', photo, comment: 'Review restored', hesitated: true },
    ]);
    expect(
      await rejected(store.claimSavedSimulation(session.id, saved.savedAt)),
    ).toMatchObject({ status: 409 });
  });

  test('preserves fractional balance arithmetic in legacy pending execution order', async () => {
    const { store } = client();
    await store.importLegacy({ table: 'sessions', records: [session] });
    const first = review(1, 0.1);
    const second = review(2, 0.2);
    first.balanceEntry.balance = 1000 + 0.1;
    second.balanceEntry.balance = first.balanceEntry.balance + 0.2;
    const saved = checkpoint(second.balanceEntry.balance);
    saved.replay.time = 122;
    saved.trading.snapshot.currentTime = 122;
    saved.trading.snapshot.pendingTradeReviews = [first, second];
    await store.importLegacy({
      table: 'pendingTradeReviews',
      records: [first, second],
    });
    await store.importLegacy({
      table: 'suspendedSimulations',
      records: [saved],
    });
    expect(
      (await store.getSavedSimulation(session.id))?.trading.snapshot.balance,
    ).toBe(second.balanceEntry.balance);
  });

  test('reports a legacy characteristic name conflict without dropping or overwriting definitions', async () => {
    const { store } = client();
    const current = {
      id: 'cloud-setup',
      name: 'Стратегия',
      values: ['Текущее значение'],
      createdAt: 1,
    };
    await store.saveCharacteristic(current);
    const nameConflict = {
      table: 'tradeCharacteristics',
      records: [
        { id: 'other', name: 'Новая', values: ['A'], createdAt: 1 },
        {
          id: 'legacy-setup',
          name: 'СТРАТЕГИЯ',
          values: ['Архивное значение'],
          createdAt: 2,
        },
      ],
    };
    expectConflict(
      await store.checkLegacy(nameConflict),
      nameConflict.table,
      'legacy-setup',
    );
    expect(await rejected(store.importLegacy(nameConflict))).toMatchObject({
      status: 409,
    });
    expect(
      (await store.list('characteristics', undefined, null)).items,
    ).toEqual([current]);
    const retry = { table: 'tradeCharacteristics', records: [current] };
    expect(await store.checkLegacy(retry)).toEqual({ conflicts: [] });
    await store.importLegacy(retry);
    const changed = {
      table: 'tradeCharacteristics',
      records: [{ ...current, values: ['Старая версия'] }],
    };
    expectConflict(await store.checkLegacy(changed), changed.table, current.id);
    expect(await rejected(store.importLegacy(changed))).toMatchObject({
      status: 409,
    });
    expect(
      (await store.list('characteristics', undefined, null)).items,
    ).toEqual([current]);
  });
});
