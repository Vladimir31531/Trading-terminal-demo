import { describe, expect, test } from 'bun:test';
import { exportHistory } from '../src/application/export-history';
import type { Instrument } from '../src/domain/market';
import type { SavedSimulation } from '../src/domain/saved-simulation';
import type { ClosedTrade, PendingTradeReview } from '../src/domain/trading';
import {
  createLegacyArchive,
  type LegacyRecords,
} from '../src/infrastructure/legacy-export';

const instrument: Instrument = {
  id: 'original-instrument',
  datasetId: 'original-dataset',
  ticker: 'TEST',
  fileName: 'prices.csv',
  fileSize: 100,
  rowCount: 2,
  firstTime: 100,
  lastTime: 200,
  createdAt: 1000,
  pointSize: 0.1,
};
function trade(id: string, blob?: Blob): ClosedTrade {
  return {
    id,
    sessionId: 'original-session',
    instrumentId: instrument.id,
    ticker: instrument.ticker,
    ticket: 1,
    orderId: `order-${id}`,
    side: 'buy',
    kind: 'market',
    volume: 0.01,
    entryPrice: 10,
    exitPrice: 11,
    openedAt: 101,
    closedAt: 102,
    profit: 10,
    closeReason: 'manual',
    characteristics: { setup: 'Breakout' },
    photo: blob ? { name: `${id}.png`, blob } : undefined,
  };
}
function review(trade: ClosedTrade): PendingTradeReview {
  return {
    trade,
    balanceEntry: {
      id: `balance-${trade.id}`,
      sessionId: trade.sessionId,
      sequence: 1,
      time: trade.closedAt,
      kind: 'trade',
      change: trade.profit,
      balance: 1010,
      tradeId: trade.id,
    },
  };
}
function records(): LegacyRecords {
  return {
    tradeCharacteristics: [
      { id: 'setup', name: 'Setup', values: ['Breakout'], createdAt: 1 },
    ],
    sessions: [
      {
        id: 'original-session',
        instrumentId: instrument.id,
        datasetId: instrument.datasetId,
        ticker: instrument.ticker,
        startedAt: 1000,
        tradeCount: 1,
        totalProfit: 10,
        initialBalance: 1000,
        balance: 1010,
      },
    ],
    trades: [],
    balanceHistory: [],
    pendingTradeReviews: [],
    suspendedSimulations: [],
  };
}

describe('main version-1 legacy export', () => {
  test('preserves all six tables, identifiers, preferences and full saved state', async () => {
    const source = records();
    const ordinary = trade(
      'confirmed',
      new Blob(['confirmed photo'], { type: 'image/jpeg' }),
    );
    const pending = review(trade('pending', new Blob(['pending photo'])));
    const snapshotOnly = review(
      trade(
        'snapshot/only',
        new Blob(['x'.repeat(40000)], { type: 'image/png' }),
      ),
    );
    const saved: SavedSimulation = {
      sessionId: 'original-session',
      instrument,
      settings: { startTime: 100, endTime: 200, speed: 3 },
      replay: { time: 150, speed: 3, delivered: true, budget: 0.25 },
      trading: {
        snapshot: {
          sessionId: 'original-session',
          currentTime: 150,
          balance: 1010,
          orders: [
            {
              id: 'open-order',
              ticket: 2,
              instrumentId: instrument.id,
              ticker: instrument.ticker,
              side: 'sell',
              kind: 'limit',
              status: 'pending',
              volume: 0.02,
              price: 20,
              currentPrice: 12,
              profit: 0,
              placedAt: 149,
            },
          ],
          markers: [
            {
              id: 'original-marker',
              orderId: 'open-order',
              phase: 'open',
              time: 149,
              price: 12,
              side: 'sell',
            },
          ],
          pendingTradeReviews: [pending, snapshotOnly],
          finished: false,
        },
        pointValuePer001: 2.75,
        nextTicket: 3,
        balanceSequence: 2,
      },
      timeframe: '5m',
      tradeVolume: '0.02',
      drawings: '[{"id":"drawing"}]',
      savedAt: 2000,
    };
    source.trades = [ordinary];
    source.balanceHistory = [pending.balanceEntry];
    source.pendingTradeReviews = [pending];
    source.suspendedSimulations = [saved];
    const preferences = {
      timeZone: 'Europe/Chisinau',
      pointValues: { [instrument.id]: '2.75' },
    };
    const blob = await createLegacyArchive(source, [instrument], preferences);
    const archived = JSON.parse(await blob.text());
    expect(blob.type.split(';')[0]).toBe('application/json');
    expect(archived.version).toBe(1);
    expect(Number.isFinite(Date.parse(archived.exportedAt))).toBe(true);
    expect(Object.keys(archived.tables).sort()).toEqual(
      Object.keys(source).sort(),
    );
    expect(archived.tables.sessions).toEqual(source.sessions);
    expect(archived.tables.tradeCharacteristics).toEqual(
      source.tradeCharacteristics,
    );
    expect(archived.tables.balanceHistory).toEqual(source.balanceHistory);
    expect(archived.preferences).toEqual(preferences);
    expect(archived.instruments).toEqual([instrument]);
    expect(
      archived.photos.map((photo: { tradeId: string }) => photo.tradeId),
    ).toEqual(['confirmed', 'pending', 'snapshot/only']);
    expect(
      archived.photos.map((photo: { base64: string }) => atob(photo.base64)),
    ).toEqual(['confirmed photo', 'pending photo', 'x'.repeat(40000)]);
    expect(
      archived.photos.map((photo: { type: string }) => photo.type),
    ).toEqual(['image/jpeg', 'image/png', 'image/png']);
    expect(archived.tables.trades[0].photo).toEqual({
      name: 'confirmed.png',
      url: '/api/history/photos/confirmed',
    });
    expect(archived.tables.pendingTradeReviews[0].trade.photo).toEqual({
      name: 'pending.png',
      url: '/api/history/photos/pending',
    });
    const snapshot = archived.tables.suspendedSimulations[0];
    expect(
      snapshot.trading.snapshot.pendingTradeReviews[1].trade.photo,
    ).toEqual({
      name: 'snapshot/only.png',
      url: '/api/history/photos/snapshot%2Fonly',
    });
    expect(snapshot.replay).toEqual(saved.replay);
    expect(snapshot.settings).toEqual(saved.settings);
    expect(snapshot.trading.snapshot.orders).toEqual(
      saved.trading.snapshot.orders,
    );
    expect(snapshot.trading.snapshot.markers).toEqual(
      saved.trading.snapshot.markers,
    );
    expect(snapshot.trading.nextTicket).toBe(saved.trading.nextTicket);
    expect(snapshot.trading.balanceSequence).toBe(
      saved.trading.balanceSequence,
    );
    expect(snapshot.drawings).toBe(saved.drawings);
    expect(await pending.trade.photo?.blob.text()).toBe('pending photo');
    expect(saved.trading.snapshot.pendingTradeReviews?.[1]).toBe(snapshotOnly);
    expect(snapshotOnly.trade.photo?.blob).toBeInstanceOf(Blob);
    expect(JSON.stringify(archived.tables)).not.toContain('"blob"');
  });

  test('exports empty tables and trades without photos without adding photo data', async () => {
    const source = records();
    source.trades = [trade('no-photo')];
    const archived = JSON.parse(
      await (await createLegacyArchive(source, [], { pointValues: {} })).text(),
    );
    expect(archived.photos).toEqual([]);
    expect(archived.tables.trades).toEqual(
      JSON.parse(JSON.stringify(source.trades)),
    );
    expect(archived.tables.pendingTradeReviews).toEqual([]);
    expect(archived.tables.suspendedSimulations).toEqual([]);
  });
});

describe('checkpoint before history export', () => {
  test('does not read or save an archive when checkpoint preparation fails', async () => {
    const calls: string[] = [];
    await expect(
      exportHistory({
        prepare: async () => {
          calls.push('prepare');
          return false;
        },
        createArchive: async () => {
          calls.push('archive');
          return new Blob();
        },
        saveArchive: async () => {
          calls.push('save');
          return '/unused';
        },
      }),
    ).rejects.toThrow('Экспорт не выполнен');
    expect(calls).toEqual(['prepare']);
  });

  test('waits for active state persistence before reading the archive', async () => {
    const calls: string[] = [];
    let finishPreparation: (() => void) | undefined;
    const prepared = new Promise<void>((resolve) => {
      finishPreparation = resolve;
    });
    const archive = new Blob(['saved checkpoint']);
    const result = exportHistory({
      prepare: async () => {
        calls.push('prepare');
        await prepared;
        calls.push('persisted');
        return true;
      },
      createArchive: async () => {
        calls.push('archive');
        return archive;
      },
      saveArchive: async (value) => {
        expect(value).toBe(archive);
        calls.push('save');
        return '/project/.data/backups/copy.json';
      },
    });
    expect(calls).toEqual(['prepare']);
    finishPreparation?.();
    expect(await result).toBe('/project/.data/backups/copy.json');
    expect(calls).toEqual(['prepare', 'persisted', 'archive', 'save']);
  });
});
