import { describe, expect, test } from 'bun:test';
import { hydrateRestoredTradingQuote } from '../src/application/restore-trading-quote';
import { SimulationEngine } from '../src/application/simulation-engine';
import { TradingEngine } from '../src/application/trading-engine';
import type { Candle, Instrument } from '../src/domain/market';
import { buildRecoveredSimulation } from '../src/domain/session-recovery';
import type { ClosedTrade, TradingSession } from '../src/domain/trading';

const instrument: Instrument = {
  id: 'gold',
  datasetId: 'csv',
  ticker: 'XAU/USD',
  fileName: 'gold.csv',
  fileSize: 1,
  rowCount: 3,
  firstTime: 100,
  lastTime: 110,
  createdAt: 1,
  pointSize: 0.1,
  pricePrecision: 1,
};
const session: TradingSession = {
  id: 'session',
  instrumentId: 'gold',
  datasetId: 'csv',
  ticker: 'XAU/USD',
  startedAt: 100_000,
  simulationStartTime: 100,
  tradeCount: 1,
  totalProfit: -5,
  initialBalance: 1000,
  balance: 995,
};
const trade: ClosedTrade = {
  id: 'trade',
  sessionId: session.id,
  ticket: 1,
  instrumentId: instrument.id,
  ticker: instrument.ticker,
  side: 'buy',
  kind: 'market',
  volume: 0.01,
  entryPrice: 99,
  exitPrice: 98.5,
  profit: -5,
  openedAt: 100,
  closedAt: 101,
  closeReason: 'stop-loss',
};
const recovered = () =>
  buildRecoveredSimulation({
    session,
    instrument,
    trades: [trade],
    savedAt: 1000,
    balanceHistory: [],
    pointValuePer001: 1,
  });
const second: Candle = {
  time: 101,
  open: 100,
  high: 106,
  low: 98.5,
  close: 105,
};
const writer = {
  async deleteClosedTrade() {
    return undefined;
  },
  async stageClosedTrade() {},
  async saveClosedTrade() {},
  async finishSession() {},
};

describe('current quote for a restored simulation', () => {
  test('restores each instrument independently when the visible chart has no price', async () => {
    const saved = recovered();
    saved.instruments = [
      instrument,
      {
        ...instrument,
        id: 'oil',
        ticker: 'OIL',
        datasetId: 'oil-csv',
        firstTime: 104,
      },
    ];
    saved.trading.snapshot.activeInstrumentId = 'oil';
    const hydrated = await hydrateRestoredTradingQuote(saved, {
      async loadSeconds(datasetId) {
        expect(datasetId).toBe(instrument.datasetId);
        return { candles: [second], hasMore: false, hasNewer: false };
      },
    });
    expect(hydrated.trading.snapshot.currentPrices).toEqual({ gold: 105 });
    expect(hydrated.trading.snapshot.currentPrice).toBeUndefined();
    expect(
      await hydrateRestoredTradingQuote(hydrated, {
        async loadSeconds() {
          throw new Error('duplicate quote read');
        },
      }),
    ).toBe(hydrated);
  });

  test('restores a recovered session paused and immediately places limits using source Close rather than the trade exit', async () => {
    const saved = recovered();
    const requests: unknown[][] = [];
    const source = {
      async loadSeconds(
        datasetId: string,
        from: number,
        through: number,
        after?: number,
        limit?: number,
      ) {
        requests.push([datasetId, from, through, after, limit]);
        return {
          candles: after === undefined ? [second] : [],
          hasMore: false,
          hasNewer: false,
        };
      },
    };
    const hydrated = await hydrateRestoredTradingQuote(saved, source);
    const replay = SimulationEngine.restore(
      instrument.datasetId,
      hydrated.settings,
      source,
      hydrated.replay,
    );
    const trading = TradingEngine.restore(
      session,
      instrument,
      writer,
      hydrated.trading,
    );
    trading.connect(replay);
    await replay.start();
    expect(() => trading.placeLimit('buy', 104, 0.01)).not.toThrow();
    expect(() => trading.placeLimit('sell', 106, 0.02)).not.toThrow();
    expect(trading.getSnapshot().orders).toHaveLength(2);
    expect(trading.getSnapshot().currentPrice).toBe(second.close);
    expect(trading.getSnapshot().currentPrice).not.toBe(trade.exitPrice);
    expect(replay.getSnapshot()).toMatchObject({ status: 'paused', time: 101 });
    expect(hydrated.replay).toEqual(saved.replay);
    expect(hydrated.trading.snapshot.currentTime).toBe(
      saved.trading.snapshot.currentTime,
    );
    expect(saved.trading.snapshot.currentPrice).toBeUndefined();
    expect(requests[0]).toEqual(['csv', 101, 101, undefined, 1]);
    trading.detach();
    replay.destroy();
  });

  test('retains an existing checkpoint quote without reading CSV', async () => {
    const saved = recovered();
    saved.trading.snapshot.currentPrice = 123;
    const result = await hydrateRestoredTradingQuote(saved, {
      async loadSeconds() {
        throw new Error('Unexpected CSV read');
      },
    });
    expect(result).toBe(saved);
    expect(result.trading.snapshot.currentPrice).toBe(123);
  });

  test('does not reveal the first price before the replay has delivered a source second', async () => {
    const saved = recovered();
    saved.replay.delivered = false;
    const result = await hydrateRestoredTradingQuote(saved, {
      async loadSeconds() {
        throw new Error('Unexpected CSV read');
      },
    });
    expect(result).toBe(saved);
    expect(result.trading.snapshot.currentPrice).toBeUndefined();
  });

  test.each([
    { reason: 'missing', candles: [] as Candle[] },
    { reason: 'another timestamp', candles: [{ ...second, time: 102 }] },
    { reason: 'invalid close', candles: [{ ...second, close: Number.NaN }] },
  ])(
    'rejects a $reason source second without inventing a quote',
    async ({ candles }) => {
      const saved = recovered();
      await expect(
        hydrateRestoredTradingQuote(saved, {
          async loadSeconds() {
            return { candles: [...candles], hasMore: false, hasNewer: false };
          },
        }),
      ).rejects.toThrow(
        'Не удалось загрузить текущую цену сохранённой симуляции.',
      );
      expect(saved.trading.snapshot.currentPrice).toBeUndefined();
    },
  );
});
