import { describe, expect, test } from 'bun:test';
import type { LegacyArchive } from '../src/domain/history-archive';
import {
  compatibleInstrument,
  defaultInstrumentBindings,
  getArchiveInstruments,
  prepareHistoryImport,
} from '../src/domain/history-import';
import type { Instrument } from '../src/domain/market';
import type { SavedSimulation } from '../src/domain/saved-simulation';

const local: Instrument = {
  id: 'local-gold',
  datasetId: 'local-csv',
  ticker: 'LOCAL',
  fileName: 'gold.csv',
  fileSize: 1000,
  rowCount: 100,
  firstTime: 100,
  lastTime: 199,
  pricePrecision: 3,
  pointSize: 0.1,
  createdAt: 1,
};
const cloud: Instrument = {
  ...local,
  id: 'cloud-gold',
  datasetId: 'cloud-csv',
  ticker: 'GOLD',
  createdAt: 2,
};
function fixture(): LegacyArchive {
  const trade = {
    id: 'trade',
    orderId: 'order',
    sessionId: 'session',
    instrumentId: local.id,
    ticker: 'LOCAL',
    characteristics: { setup: 'yes', archived: 'old value' },
    photo: { name: 'photo.png', url: '/api/history/photos/trade' },
  };
  const review = {
    trade: { ...trade, id: 'pending', photo: undefined },
    balanceEntry: {
      id: 'pending-balance',
      sessionId: 'session',
      tradeId: 'pending',
    },
  };
  return {
    version: 1,
    instruments: [{ ...local }],
    preferences: { timeZone: 'UTC', pointValues: { [local.id]: '1.5' } },
    photos: [
      {
        tradeId: 'trade',
        name: 'photo.png',
        type: 'image/png',
        base64: btoa('photo'),
      },
    ],
    tables: {
      tradeCharacteristics: [
        { id: 'setup', name: 'Setup', values: ['yes', 'no'], createdAt: 1 },
      ],
      sessions: [
        {
          id: 'session',
          instrumentId: local.id,
          datasetId: local.datasetId,
          ticker: 'LOCAL',
        },
      ],
      trades: [trade],
      balanceHistory: [
        { id: 'balance', sessionId: 'session', tradeId: 'trade' },
      ],
      pendingTradeReviews: [review],
      suspendedSimulations: [
        {
          sessionId: 'session',
          instrument: { ...local },
          settings: { startTime: 100, endTime: 199, speed: 10 },
          replay: { time: 150, speed: 10, delivered: true, budget: 0.5 },
          savedAt: 20,
          timeframe: '5m',
          tradeVolume: '0.02',
          drawings: '{"lines":[1]}',
          trading: {
            snapshot: {
              sessionId: 'session',
              currentTime: 150,
              balance: 1008,
              finished: false,
              orders: [
                {
                  id: 'open-order',
                  instrumentId: local.id,
                  stopLoss: 90,
                  takeProfit: 110,
                },
              ],
              markers: [{ id: 'marker', orderId: 'order', time: 140 }],
              pendingTradeReviews: [structuredClone(review)],
            },
            nextTicket: 4,
            balanceSequence: 2,
            pointValuePer001: 1.5,
          },
        },
      ],
    },
  };
}

describe('cross-device simulation history import', () => {
  test('maps all replay, session, order and review references without altering execution state or the source', () => {
    const source = fixture();
    const before = JSON.stringify(source);
    expect(defaultInstrumentBindings(source, [cloud])).toEqual({
      [local.id]: cloud.id,
    });
    const mapped = prepareHistoryImport(
      source,
      [cloud],
      { [local.id]: cloud.id },
      [],
    );
    expect(mapped.tables.sessions[0]).toMatchObject({
      instrumentId: cloud.id,
      datasetId: cloud.datasetId,
      id: 'session',
      ticker: 'LOCAL',
    });
    expect(mapped.tables.trades[0]).toMatchObject({
      id: 'trade',
      orderId: 'order',
      instrumentId: cloud.id,
      photo: { url: '/api/history/photos/trade' },
    });
    expect(mapped.tables.pendingTradeReviews[0]).toMatchObject({
      trade: { instrumentId: cloud.id },
    });
    const checkpoint = mapped.tables.suspendedSimulations[0] as SavedSimulation;
    expect(checkpoint.instrument).toEqual(cloud);
    expect(checkpoint.trading.snapshot.orders[0]).toMatchObject({
      id: 'open-order',
      instrumentId: cloud.id,
      stopLoss: 90,
      takeProfit: 110,
    });
    expect(
      checkpoint.trading.snapshot.pendingTradeReviews?.[0].trade.instrumentId,
    ).toBe(cloud.id);
    expect(checkpoint.replay).toEqual(
      (source.tables.suspendedSimulations[0] as SavedSimulation).replay,
    );
    expect(checkpoint.trading.snapshot.markers).toEqual(
      (source.tables.suspendedSimulations[0] as SavedSimulation).trading
        .snapshot.markers,
    );
    expect(checkpoint.drawings).toBe('{"lines":[1]}');
    expect(mapped.tables.balanceHistory).toEqual(source.tables.balanceHistory);
    expect(mapped.photos).toEqual(source.photos);
    expect(mapped.preferences?.pointValues).toEqual({ [cloud.id]: '1.5' });
    expect(JSON.stringify(source)).toBe(before);
  });

  test('matches CSV metadata and point size instead of names, and requires a choice for ambiguous matches', () => {
    for (const change of [
      { fileName: 'other.csv' },
      { fileSize: 999 },
      { rowCount: 99 },
      { firstTime: 101 },
      { lastTime: 200 },
      { pointSize: 0.01 },
      { pricePrecision: 2 },
    ])
      expect(compatibleInstrument(local, { ...cloud, ...change })).toBe(false);
    expect(compatibleInstrument(local, cloud)).toBe(true);
    expect(
      defaultInstrumentBindings(fixture(), [cloud, { ...cloud, id: 'other' }]),
    ).toEqual({});
    expect(() => prepareHistoryImport(fixture(), [cloud], {}, [])).toThrow(
      'сначала загрузите тот же CSV',
    );
    expect(() =>
      prepareHistoryImport(
        fixture(),
        [{ ...cloud, pointSize: 1 }],
        { [local.id]: cloud.id },
        [],
      ),
    ).toThrow('размер пункта');
  });

  test('reuses equivalent characteristic definitions and remaps answers including checkpoint reviews', () => {
    const source = fixture();
    const result = prepareHistoryImport(
      source,
      [cloud],
      { [local.id]: cloud.id },
      [
        {
          id: 'cloud-setup',
          name: 'setup',
          values: ['no', 'yes'],
          createdAt: 2,
        },
      ],
    );
    expect(result.tables.tradeCharacteristics).toEqual([]);
    expect(result.tables.trades[0]).toMatchObject({
      characteristics: { 'cloud-setup': 'yes', archived: 'old value' },
    });
    expect(
      (result.tables.suspendedSimulations[0] as SavedSimulation).trading
        .snapshot.pendingTradeReviews?.[0].trade.characteristics,
    ).toEqual({ 'cloud-setup': 'yes', archived: 'old value' });
    expect(() =>
      prepareHistoryImport(source, [cloud], { [local.id]: cloud.id }, [
        {
          id: 'cloud-setup',
          name: 'Setup',
          values: ['different'],
          createdAt: 2,
        },
      ]),
    ).toThrow('отличается');
  });

  test('gets metadata from saved states and rejects replaced CSV and conflicting merged preferences', () => {
    const source = fixture();
    delete source.instruments;
    expect(getArchiveInstruments(source)).toEqual([local]);
    source.instruments = [
      { ...local, datasetId: 'replaced', fileName: 'changed.csv' },
    ];
    expect(() => getArchiveInstruments(source)).toThrow('разные CSV');
    const merged = fixture();
    merged.instruments?.push({ ...local, id: 'local-copy' });
    merged.preferences = {
      pointValues: { [local.id]: '1', 'local-copy': '2' },
    };
    expect(() =>
      prepareHistoryImport(
        merged,
        [cloud],
        { [local.id]: cloud.id, 'local-copy': cloud.id },
        [],
      ),
    ).toThrow('разные цены пункта');
  });

  test('allows historical records of removed instruments when no continuation is requested', () => {
    const source = fixture();
    source.tables.suspendedSimulations = [];
    expect(prepareHistoryImport(source, [], {}, []).tables.trades).toEqual(
      source.tables.trades,
    );
  });
});
