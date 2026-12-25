import { afterAll, beforeAll, describe, expect, test } from 'bun:test';
import { SQL } from 'bun';
import { PostgresMarketStore } from '../server/cloud/market-store';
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

  test('rejects duplicates, mismatched primary markets and disjoint periods before SQL', async () => {
    const { instrument, settings } = checkpoint();
    const other = { ...instrument, id: 'silver', datasetId: 'silver-csv' };
    for (const instruments of [
      [],
      [instrument, instrument],
      [other, instrument],
      [
        instrument,
        {
          ...other,
          firstTime: settings.endTime + 1,
          lastTime: settings.endTime + 2,
        },
      ],
    ]) {
      await expect(
        handleHistory(
          post('startSession', [
            { ...session, instruments, simulationSettings: settings },
          ]),
          disconnected,
          'owner',
        ),
      ).rejects.toMatchObject({ status: 400 });
    }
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

  test('rejects malformed review edits and financial fields before querying history', async () => {
    for (const [selections, details] of [
      [null, {}],
      [{ setup: 1 }, {}],
      [{}, { profit: 999 }],
      [{}, { hesitated: 'yes' }],
      [{}, { comment: 7 }],
      [{}, { photo: { mode: 'replace', uploadId: '' } }],
      [{}, { photo: { mode: 'unknown' } }],
      [{}, { photo: { mode: ['remove'] } }],
      [{}, { photo: { mode: { toString: null } } }],
    ])
      await expect(
        handleHistory(
          post('updateClosedTradeReview', [
            session.id,
            'trade',
            selections,
            details,
          ]),
          disconnected,
          'owner',
        ),
      ).rejects.toMatchObject({ status: 400 });
  });

  test('rejects non-array or oversized session drawings before querying history', async () => {
    for (const value of [undefined, {}, 1, '', '{}', 'null', 'broken'])
      await expect(
        handleHistory(
          post('saveSessionDrawings', [session.id, value]),
          disconnected,
          'owner',
        ),
      ).rejects.toMatchObject({ status: 400 });
    await expect(
      handleHistory(
        post('saveSessionDrawings', [
          session.id,
          JSON.stringify(['я'.repeat(1024 * 1024)]),
        ]),
        disconnected,
        'owner',
      ),
    ).rejects.toMatchObject({ status: 413 });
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
  async function recoveryMarket(owner: string, rows = 101, source = session) {
    const market = new PostgresMarketStore(sql, owner);
    const job = await market.beginImport({
      id: source.instrumentId,
      datasetId: source.datasetId,
      ticker: source.ticker,
      fileName: 'recovery.csv',
      fileSize: 1024,
      pointSize: 0.1,
    });
    await market.appendImport(
      job.id,
      0,
      Array.from({ length: rows }, (_, index) => ({
        time: 100 + index,
        open: 4000,
        high: 4001,
        low: 3999,
        close: 4000.5,
      })),
    );
    const instrument = await market.finishImport(job.id);
    return { market, instrument };
  }
  async function multiMarket() {
    const { owner, store } = client();
    const { market, instrument: gold } = await recoveryMarket(owner, 21);
    const { instrument: silver } = await recoveryMarket(owner, 101, {
      ...session,
      instrumentId: 'silver',
      datasetId: 'silver-csv',
      ticker: 'XAG/USD',
    });
    const settings = { startTime: 90, endTime: 190, speed: 10 };
    const instruments = [gold, silver];
    const multi = {
      ...session,
      instruments,
      simulationStartTime: settings.startTime,
      simulationSettings: settings,
    };
    await store.startSession(multi);
    return { owner, store, market, gold, silver, settings, instruments, multi };
  }
  async function recoveryFixture(changes: Partial<TradingSession> = {}) {
    const { owner, store } = client();
    const { market, instrument } = await recoveryMarket(owner);
    const recordedSession = {
      ...session,
      tradeCount: 2,
      totalProfit: 20,
      balance: 1020,
      ...changes,
    };
    const laterClose = {
      ...review(3, 10).trade,
      openedAt: 110,
      closedAt: 150,
    };
    const earlierClose = {
      ...review(8, 10).trade,
      openedAt: 120,
      closedAt: 140,
    };
    const trades = [laterClose, earlierClose];
    const balances: BalanceHistoryEntry[] = [
      {
        id: 'recovery-initial',
        sessionId: session.id,
        sequence: 0,
        time: 100,
        kind: 'initial',
        change: 1000,
        balance: 1000,
      },
      {
        id: 'recovery-earlier',
        sessionId: session.id,
        sequence: 4,
        time: 140,
        kind: 'trade',
        change: 10,
        balance: 1010,
        tradeId: earlierClose.id,
      },
      {
        id: 'recovery-later',
        sessionId: session.id,
        sequence: 9,
        time: 150,
        kind: 'trade',
        change: 10,
        balance: 1020,
        tradeId: laterClose.id,
      },
    ];
    await store.importLegacy({ table: 'sessions', records: [recordedSession] });
    await store.importLegacy({ table: 'trades', records: trades });
    await store.importLegacy({ table: 'balanceHistory', records: balances });
    return {
      owner,
      store,
      market,
      instrument,
      recordedSession,
      trades,
      balances,
    };
  }
  function recoveryExpected(recovery: {
    saved: SavedSimulation;
    tradeCount: number;
  }) {
    return {
      time: recovery.saved.replay.time,
      balance: recovery.saved.trading.snapshot.balance,
      tradeCount: recovery.tradeCount,
    };
  }
  async function uploadReviewPhoto(
    owner: string,
    tradeId: string,
    uploadId: string,
    bytes: number[],
    options: {
      draft?: boolean;
      part?: number;
      parts?: number;
      name?: string;
    } = {},
  ) {
    const query = new URLSearchParams({
      part: String(options.part ?? 0),
      parts: String(options.parts ?? 1),
      name: options.name ?? 'photo.png',
      type: 'image/png',
      uploadId,
    });
    if (options.draft) query.set('draft', '1');
    return handleHistory(
      new Request(
        `https://terminal.example/api/history/photos/${encodeURIComponent(tradeId)}?${query}`,
        { method: 'POST', body: new Uint8Array(bytes) },
      ),
      sql,
      owner,
    );
  }
  async function photoBytes(store: PostgresTradingStore, tradeId: string) {
    const response = await store.getPhoto(
      tradeId,
      new AbortController().signal,
    );
    return [...new Uint8Array(await response.arrayBuffer())];
  }
  beforeAll(async () => {
    sql = new SQL(process.env.CLOUD_TEST_DATABASE_URL as string, { max: 4 });
    for (const name of [
      '001-history.sql',
      '002-market.sql',
      '003-preferences.sql',
      '004-review-photo-parts.sql',
      '005-session-drawings.sql',
    ])
      await sql.unsafe(
        await Bun.file(
          new URL(`../server/cloud/migrations/${name}`, import.meta.url),
        ).text(),
      );
  });
  afterAll(async () => {
    if (!sql) return;
    for (const owner of owners) {
      await sql`DELETE FROM terminal_sessions WHERE owner_id=${owner}`;
      await sql`DELETE FROM terminal_characteristics WHERE owner_id=${owner}`;
      await sql`DELETE FROM terminal_preferences WHERE owner_id=${owner}`;
      await sql`DELETE FROM market_instruments WHERE owner_id=${owner}`;
      await sql`DELETE FROM market_datasets WHERE owner_id=${owner}`;
    }
    await sql.close();
  });

  test('keeps session drawings after a checkpoint is claimed and a fresh client loads them', async () => {
    const { owner, store } = client();
    const drawings =
      '[{"id":"saved-line","kind":"horizontal-line","points":[{"time":121,"price":4001}]}]';
    await store.startSession(session);
    await store.saveSimulation({ ...checkpoint(), drawings });
    await store.claimSavedSimulation(session.id, 1);
    expect(await store.getSavedSimulation(session.id)).toBeUndefined();
    const response = await handleHistory(
      new Request(
        `https://terminal.example/api/history?resource=drawings&id=${session.id}`,
      ),
      sql,
      owner,
    );
    expect(response.status).toBe(200);
    expect(await response.json()).toEqual({ json: drawings });
  });

  test('uses latest autosaved drawings through snapshots and recovery and keeps explicit clearing', async () => {
    const { owner, store, recordedSession, trades, balances } =
      await recoveryFixture();
    const initial = await store.previewRecovery(session.id);
    const saved = { ...initial.saved, drawings: '[{"id":"older"}]' };
    await store.saveSimulation(saved);
    const latest = '[{"id":"latest"}]';
    const response = await handleHistory(
      post('saveSessionDrawings', [session.id, latest]),
      sql,
      owner,
    );
    expect(response.status).toBe(200);
    expect((await store.getSavedSimulation(session.id))?.drawings).toBe(latest);
    expect((await store.previewRecovery(session.id)).saved.drawings).toBe(
      latest,
    );
    await store.saveSimulation({
      ...saved,
      savedAt: saved.savedAt + 1,
      drawings: undefined,
    });
    expect((await store.getSavedSimulation(session.id))?.drawings).toBe(latest);
    await store.saveSessionDrawings(session.id, '[]');
    expect((await store.getSavedSimulation(session.id))?.drawings).toBe('[]');
    await store.claimSavedSimulation(session.id, saved.savedAt + 1);
    const preview = await store.previewRecovery(session.id);
    expect(preview.source).toBe('history');
    expect(preview.saved.drawings).toBe('[]');
    const recovered = await store.recoverSession(
      session.id,
      recoveryExpected(preview),
    );
    expect(recovered.saved.drawings).toBe('[]');
    expect(await store.loadSessionDrawings(session.id)).toBe('[]');
    expect(await store.getSession(session.id)).toEqual(recordedSession);
    expect((await store.list('trades', session.id, null)).items).toEqual(
      trades,
    );
    expect((await store.list('balance', session.id, null)).items).toEqual(
      balances,
    );
  });

  test('persists final drawing edits after natural completion without changing the ended session', async () => {
    const { store } = client();
    await store.startSession(session);
    await store.saveSessionDrawings(session.id, '[{"id":"before-finish"}]');
    await store.finishSession(session.id, 150_000);
    const finished = await store.getSession(session.id);
    const balances = await store.list('balance', session.id, null);
    expect(await store.loadSessionDrawings(session.id)).toBe(
      '[{"id":"before-finish"}]',
    );
    await store.saveSessionDrawings(session.id, '[{"id":"last-edit"}]');
    expect(await store.loadSessionDrawings(session.id)).toBe(
      '[{"id":"last-edit"}]',
    );
    expect(await store.getSession(session.id)).toEqual(finished);
    expect(await store.list('balance', session.id, null)).toEqual(balances);
  });

  test('scopes drawings by session and owner and removes them only with their session', async () => {
    const { owner, store } = client();
    const other = client();
    await store.startSession(session);
    await store.startSession({ ...session, id: 'second-session' });
    await other.store.startSession(session);
    const empty = await handleHistory(
      new Request(
        `https://terminal.example/api/history?resource=drawings&id=${session.id}`,
      ),
      sql,
      owner,
    );
    expect(await empty.json()).toEqual({});
    await store.saveSessionDrawings(session.id, '[{"id":"first"}]');
    await store.saveSessionDrawings('second-session', '[{"id":"second"}]');
    expect(await store.loadSessionDrawings(session.id)).toBe(
      '[{"id":"first"}]',
    );
    expect(await store.loadSessionDrawings('second-session')).toBe(
      '[{"id":"second"}]',
    );
    expect(await other.store.loadSessionDrawings(session.id)).toBeUndefined();
    expect(
      await rejected(other.store.loadSessionDrawings('second-session')),
    ).toMatchObject({ status: 404 });
    expect(
      await rejected(other.store.saveSessionDrawings('second-session', '[]')),
    ).toMatchObject({ status: 404 });
    await store.deleteSession(session.id);
    await store.startSession(session);
    expect(await store.loadSessionDrawings(session.id)).toBeUndefined();
    expect(await store.loadSessionDrawings('second-session')).toBe(
      '[{"id":"second"}]',
    );
  });

  test('loads pre-upgrade session/checkpoint drawings and preserves them when the checkpoint is claimed', async () => {
    for (const legacySessionDrawings of [
      undefined,
      '[{"id":"legacy-session"}]',
    ]) {
      const { owner, store } = client();
      await store.startSession({
        ...session,
        ...(legacySessionDrawings === undefined
          ? {}
          : { drawings: legacySessionDrawings }),
      });
      const saved = { ...checkpoint(), drawings: '{"drawings":[]}' };
      // A pre-upgrade checkpoint has no row in the new drawings table.
      await sql`INSERT INTO terminal_checkpoints (owner_id,session_id,saved_at,payload) VALUES (${owner},${session.id},${saved.savedAt},${saved}::jsonb)`;
      const expected = legacySessionDrawings ?? saved.drawings;
      expect(await store.loadSessionDrawings(session.id)).toBe(expected);
      expect((await store.getSavedSimulation(session.id))?.drawings).toBe(
        expected,
      );
      await store.claimSavedSimulation(session.id, saved.savedAt);
      await sql.unsafe(
        await Bun.file(
          new URL(
            '../server/cloud/migrations/005-session-drawings.sql',
            import.meta.url,
          ),
        ).text(),
      );
      expect(
        await new PostgresTradingStore(sql, owner).loadSessionDrawings(
          session.id,
        ),
      ).toBe(expected);
    }
  });

  test('imports legacy drawing fields without overwriting later autosaved drawings on retry', async () => {
    const { store } = client();
    const legacySession = { ...session, drawings: '[{"id":"session-backup"}]' };
    const saved = { ...checkpoint(), drawings: '[{"id":"checkpoint-backup"}]' };
    for (const batch of [
      { table: 'sessions', records: [legacySession] },
      { table: 'suspendedSimulations', records: [saved] },
    ])
      await store.importLegacy(batch);
    expect(await store.loadSessionDrawings(session.id)).toBe(
      legacySession.drawings,
    );
    await store.saveSessionDrawings(session.id, '[{"id":"new-autosave"}]');
    await store.importLegacy({ table: 'sessions', records: [legacySession] });
    await store.importLegacy({
      table: 'suspendedSimulations',
      records: [saved],
    });
    expect(await store.loadSessionDrawings(session.id)).toBe(
      '[{"id":"new-autosave"}]',
    );
    expect((await store.getSavedSimulation(session.id))?.drawings).toBe(
      '[{"id":"new-autosave"}]',
    );
    expect(await store.getSession(session.id)).toEqual(legacySession);
    await store.claimSavedSimulation(session.id, saved.savedAt);
    expect(await store.loadSessionDrawings(session.id)).toBe(
      '[{"id":"new-autosave"}]',
    );
  });

  test('previews recovery from the last persisted close without writing a checkpoint or history', async () => {
    const { owner, store, instrument, recordedSession, trades, balances } =
      await recoveryFixture();
    const response = await handleHistory(
      new Request(
        `https://terminal.example/api/history?resource=recovery&id=${session.id}`,
      ),
      sql,
      owner,
    );
    expect(response.status).toBe(200);
    const preview = (await response.json()) as Awaited<
      ReturnType<PostgresTradingStore['previewRecovery']>
    >;
    expect(preview).toMatchObject({
      source: 'history',
      tradeCount: 2,
      saved: {
        sessionId: session.id,
        instrument,
        settings: { startTime: 100, endTime: 200 },
        replay: { time: 150, delivered: true, budget: 0 },
        trading: {
          snapshot: {
            sessionId: session.id,
            currentTime: 150,
            balance: 1020,
            orders: [],
            finished: false,
          },
          nextTicket: 9,
          balanceSequence: 9,
        },
      },
    });
    expect(preview.saved.trading.snapshot.currentPrice).toBeUndefined();
    expect(preview.saved.trading.snapshot.markers).toHaveLength(4);
    expect(preview.saved.trading.snapshot.markers).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          orderId: 'order-3',
          phase: 'close',
          time: 150,
          price: 4001,
        }),
        expect.objectContaining({
          orderId: 'order-8',
          phase: 'open',
          time: 120,
          price: 4000,
        }),
      ]),
    );
    expect(await store.getSavedSimulation(session.id)).toBeUndefined();
    expect(await store.getSession(session.id)).toEqual(recordedSession);
    expect((await store.list('trades', session.id, null)).items).toEqual(
      trades,
    );
    expect((await store.list('balance', session.id, null)).items).toEqual(
      balances,
    );
  });

  test('confirms a preview through HTTP and persists only its recovery checkpoint', async () => {
    const { owner, store, recordedSession, trades, balances } =
      await recoveryFixture();
    const preview = await store.previewRecovery(session.id);
    const response = await handleHistory(
      post('recoverSession', [session.id, recoveryExpected(preview)]),
      sql,
      owner,
    );
    expect(response.status).toBe(200);
    const recovered = (await response.json()) as typeof preview;
    expect(recovered).toMatchObject({ source: 'history', tradeCount: 2 });
    expect(recovered.saved.replay.time).toBe(150);
    expect(recovered.saved.trading.snapshot.balance).toBe(1020);
    expect(await store.getSavedSimulation(session.id)).toEqual(recovered.saved);
    expect(await store.getSession(session.id)).toEqual(recordedSession);
    expect((await store.list('trades', session.id, null)).items).toEqual(
      trades,
    );
    expect((await store.list('balance', session.id, null)).items).toEqual(
      balances,
    );
    const retry = await store.recoverSession(
      session.id,
      recoveryExpected(preview),
    );
    expect(retry.source).toBe('checkpoint');
    expect(retry.saved).toEqual(recovered.saved);
  });

  test('recovers an empty active session at its undelivered start without inventing trades', async () => {
    const { owner, store } = client();
    await recoveryMarket(owner);
    await store.startSession(session);
    const preview = await store.previewRecovery(session.id);
    expect(preview).toMatchObject({
      source: 'history',
      tradeCount: 0,
      saved: {
        replay: { time: 100, delivered: false, budget: 0 },
        trading: {
          snapshot: { balance: 1000, orders: [], markers: [] },
          nextTicket: 1,
          balanceSequence: 0,
        },
      },
    });
    expect(await store.getSavedSimulation(session.id)).toBeUndefined();
    const recovered = await store.recoverSession(
      session.id,
      recoveryExpected(preview),
    );
    expect(await store.getSavedSimulation(session.id)).toEqual(recovered.saved);
    expect((await store.list('trades', session.id, null)).items).toEqual([]);
    expect((await store.list('balance', session.id, null)).items).toHaveLength(
      1,
    );
  });

  test('refuses recovery when the CSV has no playable time interval', async () => {
    const { owner, store } = client();
    await recoveryMarket(owner, 1);
    await store.startSession(session);
    for (const operation of [
      () => store.previewRecovery(session.id),
      () =>
        store.recoverSession(session.id, {
          time: 100,
          balance: 1000,
          tradeCount: 0,
        }),
    ])
      expect(await rejected(operation())).toMatchObject({ status: 409 });
    expect(await store.getSavedSimulation(session.id)).toBeUndefined();
    expect(await store.getSession(session.id)).toEqual(session);
  });

  test('preserves an existing checkpoint instead of replacing it with recovered history', async () => {
    const { store, instrument } = await recoveryFixture();
    const saved = checkpoint(1020);
    saved.instrument = instrument;
    saved.settings = { startTime: 100, endTime: 200, speed: 7 };
    saved.replay = { time: 160, speed: 7, delivered: true, budget: 0.5 };
    saved.trading.snapshot.currentTime = 160;
    saved.trading.pointValuePer001 = 2.5;
    saved.trading.nextTicket = 14;
    saved.trading.balanceSequence = 9;
    saved.timeframe = '15m';
    saved.tradeVolume = '0.07';
    await store.saveSimulation(saved);
    const preview = await store.previewRecovery(session.id);
    expect(preview).toEqual({
      source: 'checkpoint',
      tradeCount: 2,
      saved,
    });
    const recovered = await store.recoverSession(
      session.id,
      recoveryExpected(preview),
    );
    expect(recovered).toEqual(preview);
    expect(await store.getSavedSimulation(session.id)).toEqual(saved);
  });

  test('rejects a stale preview after another execution is confirmed without creating a checkpoint', async () => {
    const { store } = await recoveryFixture();
    const preview = await store.previewRecovery(session.id);
    const pending = review(12, 5);
    pending.trade.openedAt = 155;
    pending.trade.closedAt = 160;
    pending.balanceEntry.sequence = 10;
    pending.balanceEntry.time = 160;
    pending.balanceEntry.balance = 1025;
    await store.stageClosedTrade(pending);
    await store.saveClosedTrade(pending.trade, pending.balanceEntry);
    const latestSession = await store.getSession(session.id);
    const latestTrades = await store.list('trades', session.id, null);
    const latestBalances = await store.list('balance', session.id, null);
    expect(
      await rejected(
        store.recoverSession(session.id, recoveryExpected(preview)),
      ),
    ).toMatchObject({ status: 409 });
    expect(await store.getSavedSimulation(session.id)).toBeUndefined();
    expect(await store.getSession(session.id)).toEqual(latestSession);
    expect(await store.list('trades', session.id, null)).toEqual(latestTrades);
    expect(await store.list('balance', session.id, null)).toEqual(
      latestBalances,
    );
  });

  test('refuses recovery with pending reviews and leaves the pending execution untouched', async () => {
    const { store } = await recoveryFixture();
    const preview = await store.previewRecovery(session.id);
    const pending = review(12, 5);
    pending.trade.openedAt = 155;
    pending.trade.closedAt = 160;
    pending.balanceEntry.sequence = 10;
    pending.balanceEntry.time = 160;
    pending.balanceEntry.balance = 1025;
    await store.stageClosedTrade(pending);
    for (const operation of [
      () => store.previewRecovery(session.id),
      () => store.recoverSession(session.id, recoveryExpected(preview)),
    ])
      expect(await rejected(operation())).toMatchObject({ status: 409 });
    expect((await store.list('reviews', undefined, null)).items).toEqual([
      pending,
    ]);
    expect((await store.getSession(session.id))?.balance).toBe(1020);
    expect(await store.getSavedSimulation(session.id)).toBeUndefined();
  });

  test('does not reveal or recover another owner session', async () => {
    const { store } = await recoveryFixture();
    const other = client();
    const preview = await store.previewRecovery(session.id);
    for (const operation of [
      () => other.store.previewRecovery(session.id),
      () => other.store.recoverSession(session.id, recoveryExpected(preview)),
    ])
      expect(await rejected(operation())).toMatchObject({ status: 404 });
    expect(await store.getSavedSimulation(session.id)).toBeUndefined();
    expect(await other.store.getSavedSimulation(session.id)).toBeUndefined();
  });

  test('refuses ended sessions and sessions without a known initial balance', async () => {
    for (const changes of [
      { endedAt: 200_000 },
      { initialBalance: undefined },
    ]) {
      const { store, recordedSession } = await recoveryFixture(changes);
      for (const operation of [
        () => store.previewRecovery(session.id),
        () =>
          store.recoverSession(session.id, {
            time: 150,
            balance: 1020,
            tradeCount: 2,
          }),
      ])
        expect(await rejected(operation())).toMatchObject({ status: 409 });
      expect(await store.getSession(session.id)).toEqual(recordedSession);
      expect(await store.getSavedSimulation(session.id)).toBeUndefined();
    }
  });

  test('refuses a deleted or replaced source CSV without modifying history', async () => {
    for (const change of ['delete', 'replace'] as const) {
      const { store, market, recordedSession } = await recoveryFixture();
      const preview = await store.previewRecovery(session.id);
      if (change === 'delete')
        await market.deleteInstrument(session.instrumentId);
      else {
        const job = await market.beginImport({
          instrumentId: session.instrumentId,
          ticker: session.ticker,
          fileName: 'replacement.csv',
          fileSize: 512,
          pointSize: 0.1,
        });
        await market.appendImport(job.id, 0, [
          { time: 100, open: 4000, high: 4001, low: 3999, close: 4000 },
          { time: 200, open: 4000, high: 4001, low: 3999, close: 4000 },
        ]);
        await market.finishImport(job.id);
      }
      for (const operation of [
        () => store.previewRecovery(session.id),
        () => store.recoverSession(session.id, recoveryExpected(preview)),
      ])
        expect(await rejected(operation())).toMatchObject({ status: 409 });
      expect(await store.getSession(session.id)).toEqual(recordedSession);
      expect(await store.getSavedSimulation(session.id)).toBeUndefined();
    }
  });

  test('uses the owner point value preference for recovered trading', async () => {
    const { owner, store } = await recoveryFixture();
    await sql`INSERT INTO terminal_preferences (owner_id,point_values) VALUES (${owner},${{ gold: '2.75' }}::jsonb)`;
    const preview = await store.previewRecovery(session.id);
    expect(preview.saved.trading.pointValuePer001).toBe(2.75);
    expect(await store.getSavedSimulation(session.id)).toBeUndefined();
  });

  test('round-trips a multi-market checkpoint in a partial interval, projecting only selected IDs and tickers', async () => {
    const { store, gold, silver, settings, instruments } = await multiMarket();
    const saved: SavedSimulation = {
      ...checkpoint(),
      instrument: gold,
      instruments,
      settings,
    };
    const { snapshot } = saved.trading;
    snapshot.activeInstrumentId = gold.id;
    snapshot.currentPrices = { silver: 4000.5 };
    saved.trading.pointValues = { gold: 1, silver: 2.5 };
    saved.tradeVolumes = { gold: '0.01', silver: '0.07' };
    snapshot.orders = instruments.map((item, index) => ({
      id: `limit-${item.id}`,
      ticket: index + 1,
      instrumentId: item.id,
      ticker: item.ticker,
      side: 'buy',
      kind: 'limit',
      status: 'pending',
      volume: 0.01,
      price: 3990,
      currentPrice: 4000.5,
      profit: 0,
      placedAt: 110,
    }));
    await store.saveSimulation(saved);
    expect(await store.getSavedSimulation(session.id)).toEqual(saved);
    expect((await store.list('checkpoints', undefined, null)).items).toEqual([
      {
        sessionId: session.id,
        savedAt: saved.savedAt,
        instrument: {
          id: gold.id,
          ticker: gold.ticker,
          datasetId: gold.datasetId,
        },
        instruments: instruments.map(({ id, ticker, datasetId }) => ({
          id,
          ticker,
          datasetId,
        })),
        replay: { time: 121 },
      },
    ]);
    const foreignOrder = structuredClone(saved);
    foreignOrder.trading.snapshot.orders[1].instrumentId = 'foreign';
    const stalePrice = structuredClone(saved);
    stalePrice.trading.snapshot.currentPrices = { gold: 4001 };
    stalePrice.trading.snapshot.currentPrice = 4001;
    const expiredReference = structuredClone(saved);
    expiredReference.trading.snapshot.lastPrices = { gold: 4001 };
    const duplicateReference = structuredClone(saved);
    duplicateReference.trading.snapshot.lastPrices = { silver: 4500 };
    const foreignCsv = {
      ...saved,
      instruments: [gold, { ...silver, datasetId: 'another' }],
    };
    const invalidLot = { ...saved, tradeVolumes: { silver: '-1' } };
    const foreignLot = { ...saved, tradeVolumes: { other: '0.02' } };
    for (const invalid of [
      foreignOrder,
      stalePrice,
      expiredReference,
      duplicateReference,
      foreignCsv,
      invalidLot,
      foreignLot,
    ]) {
      expect(await rejected(store.saveSimulation(invalid))).toMatchObject({
        status: 400,
      });
    }
    expect(await store.getSavedSimulation(session.id)).toEqual(saved);
    const betweenTicks = structuredClone(saved);
    betweenTicks.trading.snapshot.currentPrices = {};
    betweenTicks.trading.snapshot.lastPrices = { silver: 4000.5 };
    await store.saveSimulation(betweenTicks);
    expect(await store.getSavedSimulation(session.id)).toEqual(betweenTicks);
  });

  test('recovers one shared account across markets with instrument-scoped markers and point values', async () => {
    const { owner, store, silver, settings, instruments } = await multiMarket();
    const goldTrade = review(1, 5);
    goldTrade.trade.closedAt = 120;
    goldTrade.balanceEntry.time = 120;
    const silverTrade = review(2, -3);
    silverTrade.trade.instrumentId = silver.id;
    silverTrade.trade.ticker = silver.ticker;
    for (const pending of [goldTrade, silverTrade]) {
      await store.stageClosedTrade(pending);
      await store.saveClosedTrade(pending.trade, pending.balanceEntry);
    }
    await sql`INSERT INTO terminal_preferences (owner_id,point_values) VALUES (${owner},${{ silver: '2.75' }}::jsonb)`;
    const preview = await store.previewRecovery(session.id);
    expect(preview.saved).toMatchObject({
      instruments,
      settings,
      replay: { time: 122, speed: 10 },
      trading: {
        nextTicket: 3,
        balanceSequence: 2,
        pointValuePer001: 2.75,
        pointValues: { gold: 0.5, silver: 2.75 },
        snapshot: {
          activeInstrumentId: silver.id,
          currentTime: 122,
          balance: 1002,
        },
      },
    });
    expect(
      preview.saved.trading.snapshot.markers.map((item) => item.instrumentId),
    ).toEqual(['gold', 'gold', 'silver', 'silver']);
    const recovered = await store.recoverSession(
      session.id,
      recoveryExpected(preview),
    );
    expect(await store.getSavedSimulation(session.id)).toEqual(recovered.saved);
    expect(await store.getSession(session.id)).toMatchObject({
      tradeCount: 2,
      totalProfit: 2,
      balance: 1002,
    });
  });

  test('rejects another owner, non-member executions and recovery after a secondary CSV disappears', async () => {
    const { store, market, silver, multi } = await multiMarket();
    expect(await rejected(client().store.startSession(multi))).toMatchObject({
      status: 409,
    });
    const outside = review();
    outside.trade.instrumentId = 'foreign';
    expect(await rejected(store.stageClosedTrade(outside))).toMatchObject({
      status: 400,
    });
    await market.deleteInstrument(silver.id);
    expect(await rejected(store.previewRecovery(session.id))).toMatchObject({
      status: 409,
    });
    expect(await store.getSavedSimulation(session.id)).toBeUndefined();
    expect((await store.list('reviews', undefined, null)).items).toEqual([]);
    expect(await store.getSession(session.id)).toEqual(multi);
  });

  test('edits a recorded trade review without changing execution, balances or saved simulation', async () => {
    const { store } = client();
    await store.startSession(session);
    const pending = review();
    await store.stageClosedTrade(pending);
    await store.saveClosedTrade(pending.trade, pending.balanceEntry);
    await store.saveSimulation(checkpoint(1005));
    await store.saveCharacteristic({
      id: 'setup',
      name: 'Setup',
      values: ['A', 'B'],
      createdAt: 1,
    });
    const beforeSession = await store.getSession(session.id);
    const beforeBalances = await store.list('balance', session.id, null);
    const beforeCheckpoint = await store.getSavedSimulation(session.id);
    const beforeTrade = (await store.list('trades', session.id, null))
      .items[0] as ClosedTrade;

    await store.updateClosedTradeReview(
      session.id,
      pending.trade.id,
      { setup: 'B' },
      { hesitated: true, comment: 'After' },
    );

    expect((await store.list('trades', session.id, null)).items).toEqual([
      {
        ...beforeTrade,
        characteristics: { setup: 'B' },
        hesitated: true,
        comment: 'After',
      },
    ]);
    expect(await store.getSession(session.id)).toEqual(beforeSession);
    expect(await store.list('balance', session.id, null)).toEqual(
      beforeBalances,
    );
    expect(await store.getSavedSimulation(session.id)).toEqual(
      beforeCheckpoint,
    );
    expect((await store.list('reviews', undefined, null)).items).toEqual([]);
  });

  test('keeps the published photo until a complete draft and review are saved together', async () => {
    const { owner, store } = client();
    const pending = review();
    await store.startSession(session);
    await store.stageClosedTrade(pending);
    await uploadReviewPhoto(owner, pending.trade.id, 'old', [1, 2, 3], {
      name: 'old.png',
    });
    await store.saveClosedTrade(
      {
        ...pending.trade,
        photo: { name: 'old.png', url: '/api/history/photos/trade-1' },
      },
      pending.balanceEntry,
    );
    const beforeSession = await store.getSession(session.id);
    const beforeBalances = await store.list('balance', session.id, null);
    await uploadReviewPhoto(owner, pending.trade.id, 'replacement', [4, 5], {
      draft: true,
      parts: 2,
      name: 'new.png',
    });
    expect(await photoBytes(store, pending.trade.id)).toEqual([1, 2, 3]);
    expect(
      await rejected(
        store.updateClosedTradeReview(
          session.id,
          pending.trade.id,
          {},
          { photo: { mode: 'replace', uploadId: 'replacement' } },
        ),
      ),
    ).toMatchObject({ status: 409 });
    expect(await photoBytes(store, pending.trade.id)).toEqual([1, 2, 3]);
    await uploadReviewPhoto(owner, pending.trade.id, 'replacement', [6], {
      draft: true,
      part: 1,
      parts: 2,
      name: 'new.png',
    });
    expect(
      await rejected(
        store.updateClosedTradeReview(
          session.id,
          pending.trade.id,
          { invented: 'bad' },
          { photo: { mode: 'replace', uploadId: 'replacement' } },
        ),
      ),
    ).toMatchObject({ status: 400 });
    expect(await photoBytes(store, pending.trade.id)).toEqual([1, 2, 3]);
    for (let retry = 0; retry < 2; retry++)
      await store.updateClosedTradeReview(
        session.id,
        pending.trade.id,
        {},
        {
          comment: 'Photo saved',
          photo: { mode: 'replace', uploadId: 'replacement' },
        },
      );
    expect(await photoBytes(store, pending.trade.id)).toEqual([4, 5, 6]);
    expect(
      (await store.list('trades', session.id, null)).items[0],
    ).toMatchObject({
      comment: 'Photo saved',
      photo: { name: 'new.png', url: '/api/history/photos/trade-1' },
    });
    expect(await store.getSession(session.id)).toEqual(beforeSession);
    expect(await store.list('balance', session.id, null)).toEqual(
      beforeBalances,
    );
  });

  test('preserves historical choices in ended sessions and clears only explicit current choices', async () => {
    const { store } = client();
    const stored = {
      ...review().trade,
      characteristics: { setup: 'Archived', removed: 'Old' },
      comment: 'Original',
      hesitated: true,
    };
    await store.importLegacy({
      table: 'sessions',
      records: [
        {
          ...session,
          endedAt: 200_000,
          tradeCount: 1,
          totalProfit: 5,
          balance: 1005,
        },
      ],
    });
    await store.importLegacy({ table: 'trades', records: [stored] });
    await store.saveCharacteristic({
      id: 'setup',
      name: 'Setup',
      values: ['A', 'B'],
      createdAt: 1,
    });
    await store.saveCharacteristic({
      id: 'later',
      name: 'Created later',
      values: ['X'],
      createdAt: 2,
    });
    await store.updateClosedTradeReview(
      session.id,
      stored.id,
      { setup: 'Archived' },
      {},
    );
    expect((await store.list('trades', session.id, null)).items[0]).toEqual(
      stored,
    );
    await store.updateClosedTradeReview(
      session.id,
      stored.id,
      { setup: '' },
      { comment: '', hesitated: false },
    );
    expect((await store.list('trades', session.id, null)).items[0]).toEqual({
      ...stored,
      characteristics: { removed: 'Old' },
      comment: undefined,
      hesitated: false,
    });
    await Promise.all([
      store.updateClosedTradeReview(
        session.id,
        stored.id,
        { setup: 'A' },
        { comment: 'New' },
      ),
      store.updateClosedTradeReview(
        session.id,
        stored.id,
        {},
        { hesitated: true },
      ),
    ]);
    const expected = {
      ...stored,
      characteristics: { setup: 'A', removed: 'Old' },
      comment: 'New',
      hesitated: true,
    };
    expect((await store.list('trades', session.id, null)).items[0]).toEqual(
      expected,
    );
    const invalidChanges: Record<string, string>[] = [
      { setup: 'Invented' },
      { removed: 'Changed' },
      { removed: '' },
      { unknown: 'Old' },
    ];
    for (const changes of invalidChanges) {
      expect(
        await rejected(
          store.updateClosedTradeReview(session.id, stored.id, changes, {}),
        ),
      ).toMatchObject({ status: 400 });
      expect((await store.list('trades', session.id, null)).items[0]).toEqual(
        expected,
      );
    }
  });

  test('scopes recorded review edits and drafts to the owner and exact session', async () => {
    const { owner, store } = client();
    const other = client();
    const pending = review();
    await store.startSession(session);
    await store.startSession({ ...session, id: 'other-session' });
    await store.stageClosedTrade(pending);
    expect(
      await rejected(
        store.updateClosedTradeReview(session.id, pending.trade.id, {}, {}),
      ),
    ).toMatchObject({ status: 404 });
    expect(
      await rejected(
        uploadReviewPhoto(owner, pending.trade.id, 'draft', [1], {
          draft: true,
        }),
      ),
    ).toMatchObject({ status: 404 });
    await store.saveClosedTrade(pending.trade, pending.balanceEntry);
    await other.store.startSession(session);
    for (const operation of [
      () =>
        other.store.updateClosedTradeReview(
          session.id,
          pending.trade.id,
          {},
          {},
        ),
      () =>
        store.updateClosedTradeReview(
          'other-session',
          pending.trade.id,
          {},
          {},
        ),
      () =>
        uploadReviewPhoto(other.owner, pending.trade.id, 'draft', [1], {
          draft: true,
        }),
    ])
      expect(await rejected(operation())).toMatchObject({ status: 404 });
    expect(
      (await store.list('trades', session.id, null)).items[0],
    ).toMatchObject({ profit: 5, characteristics: {} });
    expect((await other.store.list('trades', session.id, null)).items).toEqual(
      [],
    );
  });

  test('cancels drafts without exposing unpublished photos and atomically removes published photos', async () => {
    const { owner, store } = client();
    const pending = review();
    await store.startSession(session);
    await store.stageClosedTrade(pending);
    await store.saveClosedTrade(pending.trade, pending.balanceEntry);
    await uploadReviewPhoto(owner, pending.trade.id, 'cancel', [7], {
      draft: true,
    });
    expect(
      await rejected(
        store.getPhoto(pending.trade.id, new AbortController().signal),
      ),
    ).toMatchObject({ status: 404 });
    for (let retry = 0; retry < 2; retry++) {
      const response = await handleHistory(
        new Request(
          'https://terminal.example/api/history/photos/trade-1?draft=1&uploadId=cancel',
          { method: 'DELETE' },
        ),
        sql,
        owner,
      );
      expect(response.status).toBe(200);
    }
    expect(
      await rejected(
        store.updateClosedTradeReview(
          session.id,
          pending.trade.id,
          {},
          { photo: { mode: 'replace', uploadId: 'cancel' } },
        ),
      ),
    ).toMatchObject({ status: 409 });
    await uploadReviewPhoto(owner, pending.trade.id, 'new', [8, 9], {
      draft: true,
    });
    await store.updateClosedTradeReview(
      session.id,
      pending.trade.id,
      {},
      { photo: { mode: 'replace', uploadId: 'new' } },
    );
    expect(await photoBytes(store, pending.trade.id)).toEqual([8, 9]);
    const before = await store.getSession(session.id);
    await store.updateClosedTradeReview(
      session.id,
      pending.trade.id,
      {},
      { photo: { mode: 'remove' } },
    );
    expect(
      (await store.list('trades', session.id, null)).items[0],
    ).not.toHaveProperty('photo');
    expect(
      await rejected(
        store.getPhoto(pending.trade.id, new AbortController().signal),
      ),
    ).toMatchObject({ status: 404 });
    expect(await store.getSession(session.id)).toEqual(before);
  });

  test('supersedes only staged uploads and preserves history when the additive migration is repeated', async () => {
    const { owner, store } = client();
    const pending = review();
    await store.startSession(session);
    await store.stageClosedTrade(pending);
    await uploadReviewPhoto(owner, pending.trade.id, 'published', [1]);
    await store.saveClosedTrade(
      {
        ...pending.trade,
        photo: { name: 'photo.png', url: '/api/history/photos/trade-1' },
      },
      pending.balanceEntry,
    );
    const before = await store.list('trades', session.id, null);
    await sql.unsafe(
      await Bun.file(
        new URL(
          '../server/cloud/migrations/004-review-photo-parts.sql',
          import.meta.url,
        ),
      ).text(),
    );
    expect(await store.list('trades', session.id, null)).toEqual(before);
    expect(await photoBytes(store, pending.trade.id)).toEqual([1]);
    await uploadReviewPhoto(owner, pending.trade.id, 'abandoned', [2], {
      draft: true,
      parts: 2,
    });
    expect(
      await rejected(
        uploadReviewPhoto(owner, pending.trade.id, 'abandoned', [3], {
          draft: true,
          part: 1,
          parts: 2,
          name: 'different.png',
        }),
      ),
    ).toMatchObject({ status: 409 });
    await uploadReviewPhoto(owner, pending.trade.id, 'active', [4], {
      draft: true,
    });
    expect(
      await rejected(
        store.updateClosedTradeReview(
          session.id,
          pending.trade.id,
          {},
          { photo: { mode: 'replace', uploadId: 'abandoned' } },
        ),
      ),
    ).toMatchObject({ status: 409 });
    expect(await photoBytes(store, pending.trade.id)).toEqual([1]);
    await store.updateClosedTradeReview(
      session.id,
      pending.trade.id,
      {},
      { photo: { mode: 'replace', uploadId: 'active' } },
    );
    expect(await photoBytes(store, pending.trade.id)).toEqual([4]);
  });

  test('does not mix old and new photo chunks when an edit commits during a download', async () => {
    const { owner, store } = client();
    const pending = review();
    await store.startSession(session);
    await store.stageClosedTrade(pending);
    for (let part = 0; part < 3; part++)
      await uploadReviewPhoto(owner, pending.trade.id, 'old', [part + 1], {
        part,
        parts: 3,
      });
    await store.saveClosedTrade(
      {
        ...pending.trade,
        photo: { name: 'photo.png', url: '/api/history/photos/trade-1' },
      },
      pending.balanceEntry,
    );
    const response = await store.getPhoto(
      pending.trade.id,
      new AbortController().signal,
    );
    const reader = response.body?.getReader();
    expect(reader).toBeDefined();
    expect([...((await reader?.read())?.value ?? [])]).toEqual([1]);
    await uploadReviewPhoto(owner, pending.trade.id, 'new', [9, 9, 9], {
      draft: true,
    });
    await store.updateClosedTradeReview(
      session.id,
      pending.trade.id,
      {},
      { photo: { mode: 'replace', uploadId: 'new' } },
    );
    const received: number[] = [];
    let changed = false;
    try {
      while (reader) {
        const chunk = await reader.read();
        if (chunk.done) break;
        received.push(...chunk.value);
      }
    } catch {
      changed = true;
    }
    expect(changed).toBe(true);
    expect(received).not.toContain(9);
    expect(await photoBytes(store, pending.trade.id)).toEqual([9, 9, 9]);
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
