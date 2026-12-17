import { describe, expect, test } from 'bun:test';
import {
  SimulationEngine,
  type SimulationScheduler,
} from '../src/application/simulation-engine';
import { TradingEngine } from '../src/application/trading-engine';
import type { Instrument } from '../src/domain/market';
import { buildRecoveredSimulation } from '../src/domain/session-recovery';
import type {
  BalanceHistoryEntry,
  ClosedTrade,
  TradingSession,
} from '../src/domain/trading';

const session: TradingSession = {
  id: 's',
  instrumentId: 'i',
  datasetId: 'd',
  ticker: 'TEST',
  startedAt: 1_800_000_000_000,
  tradeCount: 2,
  totalProfit: 20,
  initialBalance: 1000,
  balance: 1020,
  simulationStartTime: 100,
};
const instrument: Instrument = {
  id: 'i',
  datasetId: 'd',
  ticker: 'TEST',
  fileName: 'history.csv',
  fileSize: 1000,
  rowCount: 101,
  firstTime: 100,
  lastTime: 200,
  createdAt: 1,
  pointSize: 0.1,
};
const trade: ClosedTrade = {
  id: 'first',
  orderId: 'first-order',
  sessionId: 's',
  instrumentId: 'i',
  ticker: 'TEST',
  ticket: 3,
  side: 'buy',
  kind: 'market',
  volume: 0.01,
  entryPrice: 100,
  exitPrice: 101,
  openedAt: 110,
  closedAt: 150,
  profit: 10,
  closeReason: 'manual',
};
const trades = [
  trade,
  {
    ...trade,
    id: 'second',
    orderId: undefined,
    ticket: 8,
    openedAt: 120,
    closedAt: 140,
  },
];
const balanceHistory: BalanceHistoryEntry[] = [
  {
    id: 'initial',
    sessionId: 's',
    sequence: 0,
    time: 100,
    kind: 'initial',
    change: 1000,
    balance: 1000,
  },
  {
    id: 'last',
    sessionId: 's',
    sequence: 9,
    time: 140,
    kind: 'trade',
    tradeId: 'second',
    change: 10,
    balance: 1020,
  },
];

describe('recovery from recorded history', () => {
  test('restores both engines and continues after the recorded second without duplicating executions', async () => {
    const saved = buildRecoveredSimulation({
      session,
      instrument,
      trades,
      balanceHistory,
      savedAt: 1,
    });
    let now = 0;
    let frame: ((timestamp: number) => void) | undefined;
    const scheduler: SimulationScheduler = {
      now: () => now,
      request: (callback) => {
        frame = callback;
        return 1;
      },
      cancel: () => {
        frame = undefined;
      },
    };
    const replay = SimulationEngine.restore(
      instrument.datasetId,
      saved.settings,
      {
        async loadSeconds(_dataset, _from, _through, after) {
          return {
            candles: [151, 200]
              .filter((time) => after === undefined || time > after)
              .map((time) => ({
                time,
                open: 101,
                high: 102,
                low: 100,
                close: 101.5,
              })),
            hasMore: false,
            hasNewer: false,
          };
        },
      },
      saved.replay,
      scheduler,
    );
    let writes = 0;
    const unexpectedWrite = async (): Promise<never> => {
      writes++;
      throw new Error('Recovery must not replay a recorded execution');
    };
    const trading = TradingEngine.restore(
      session,
      instrument,
      {
        deleteClosedTrade: unexpectedWrite,
        stageClosedTrade: unexpectedWrite,
        saveClosedTrade: unexpectedWrite,
        finishSession: unexpectedWrite,
      },
      saved.trading,
    );
    try {
      await replay.start();
      trading.connect(replay);
      replay.play();
      now = 1000;
      const tick = frame;
      frame = undefined;
      tick?.(now);
      replay.pause();
      const continued = await trading.checkpoint();
      expect(replay.getSnapshot()).toMatchObject({
        time: 151,
        status: 'paused',
      });
      expect(continued.snapshot).toMatchObject({
        currentTime: 151,
        currentPrice: 101.5,
        balance: 1020,
        orders: [],
        pendingTradeReviews: [],
        finished: false,
      });
      expect(continued.snapshot.markers).toEqual(
        saved.trading.snapshot.markers,
      );
      expect(continued.nextTicket).toBe(9);
      expect(continued.balanceSequence).toBe(9);
      expect(writes).toBe(0);
    } finally {
      trading.detach();
      replay.destroy();
    }
  });

  test('builds a flat paused continuation at the last persisted close without changing history', () => {
    const input = {
      session,
      instrument,
      trades,
      balanceHistory,
      pointValuePer001: 2.5,
      savedAt: 12345,
    };
    const before = structuredClone(input);
    const saved = buildRecoveredSimulation(input);
    expect(saved.replay).toEqual({
      time: 150,
      speed: 1,
      delivered: true,
      budget: 0,
    });
    expect(saved.settings).toEqual({ startTime: 100, endTime: 200, speed: 1 });
    expect(saved.trading).toMatchObject({
      pointValuePer001: 2.5,
      nextTicket: 9,
      balanceSequence: 9,
      snapshot: {
        sessionId: 's',
        balance: 1020,
        currentTime: 150,
        orders: [],
        pendingTradeReviews: [],
        finished: false,
      },
    });
    expect(saved.trading.snapshot.currentPrice).toBeUndefined();
    expect(saved.trading.snapshot.markers).toHaveLength(4);
    expect(saved.trading.snapshot.markers).toContainEqual(
      expect.objectContaining({
        orderId: 'first-order',
        phase: 'close',
        time: 150,
        price: 101,
      }),
    );
    expect(saved.trading.snapshot.markers).toContainEqual(
      expect.objectContaining({ orderId: 'second', phase: 'open', time: 120 }),
    );
    expect(saved.drawings).toBeUndefined();
    expect(input).toEqual(before);
  });

  test('uses the most recent informative execution for point value and defaults explicitly when none exists', () => {
    const executions = [
      { ...trades[1], profit: 10 },
      { ...trade, profit: 20 },
    ];
    const input = {
      session,
      instrument,
      trades: executions,
      balanceHistory,
      savedAt: 1,
    };
    expect(buildRecoveredSimulation(input).trading.pointValuePer001).toBe(2);
    expect(
      buildRecoveredSimulation({ ...input, pointValuePer001: 0 }).trading
        .pointValuePer001,
    ).toBe(2);
    expect(
      buildRecoveredSimulation({ ...input, pointValuePer001: 2.75 }).trading
        .pointValuePer001,
    ).toBe(2.75);
    expect(
      buildRecoveredSimulation({
        ...input,
        trades: executions.map((item) => ({ ...item, profit: 0 })),
      }).trading.pointValuePer001,
    ).toBe(1);
  });

  test('recovers an empty session at its market start without using the wall-clock date', () => {
    const initialOnly = [balanceHistory[0]];
    const saved = buildRecoveredSimulation({
      session: {
        ...session,
        tradeCount: 0,
        totalProfit: 0,
        balance: 1000,
        simulationStartTime: undefined,
      },
      instrument,
      trades: [],
      balanceHistory: initialOnly,
      savedAt: 1,
    });
    expect(saved.settings.startTime).toBe(100);
    expect(saved.replay).toEqual({
      time: 100,
      speed: 1,
      delivered: false,
      budget: 0,
    });
    expect(saved.trading).toMatchObject({
      nextTicket: 1,
      balanceSequence: 0,
      pointValuePer001: 1,
      snapshot: { balance: 1000, orders: [], markers: [] },
    });
  });

  test('uses all persisted balance timestamps and preserves the recorded account balance exactly', () => {
    const saved = buildRecoveredSimulation({
      session: { ...session, balance: 1020.00000000001 },
      instrument,
      trades,
      balanceHistory: [
        ...balanceHistory,
        { ...balanceHistory[1], id: 'later', sequence: 12, time: 155 },
      ],
      savedAt: 1,
    });
    expect(saved.replay.time).toBe(155);
    expect(saved.trading.balanceSequence).toBe(12);
    expect(saved.trading.snapshot.balance).toBe(1020.00000000001);
  });

  test('rejects pending executions, finished sessions and missing financial state without inventing values', () => {
    const input = { session, instrument, trades, balanceHistory, savedAt: 1 };
    expect(() =>
      buildRecoveredSimulation({
        ...input,
        pendingReviews: [
          {
            trade,
            balanceEntry: {
              ...balanceHistory[1],
              tradeId: trade.id,
              time: trade.closedAt,
            },
          },
        ],
      }),
    ).toThrow('ожидающих сделок');
    expect(() =>
      buildRecoveredSimulation({
        ...input,
        session: { ...session, endedAt: 1 },
      }),
    ).toThrow('завершена');
    expect(() =>
      buildRecoveredSimulation({
        ...input,
        session: { ...session, initialBalance: undefined },
      }),
    ).toThrow('Баланс демосчёта');
    expect(() =>
      buildRecoveredSimulation({
        ...input,
        session: { ...session, balance: undefined },
      }),
    ).toThrow('баланс сессии');
  });

  test('requires the original dataset and remaining market seconds', () => {
    const input = { session, instrument, trades, balanceHistory, savedAt: 1 };
    expect(() =>
      buildRecoveredSimulation({
        ...input,
        instrument: { ...instrument, datasetId: 'replacement' },
      }),
    ).toThrow('CSV');
    expect(() =>
      buildRecoveredSimulation({
        ...input,
        instrument: { ...instrument, lastTime: 150 },
      }),
    ).toThrow('нет данных');
    expect(() =>
      buildRecoveredSimulation({
        ...input,
        trades: [{ ...trade, sessionId: 'another' }],
      }),
    ).toThrow('не соответствует');
    expect(() =>
      buildRecoveredSimulation({
        ...input,
        balanceHistory: [{ ...balanceHistory[0], sessionId: 'another' }],
      }),
    ).toThrow('не соответствует');
  });
});
