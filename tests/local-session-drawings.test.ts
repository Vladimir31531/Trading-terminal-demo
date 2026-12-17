import { afterEach, describe, expect, mock, spyOn, test } from 'bun:test';
import Dexie from 'dexie';
import { buildRecoveredSimulation } from '../src/domain/session-recovery';
import type { TradingSession } from '../src/domain/trading';
import {
  legacyTradingDatabase as database,
  tradingHistory,
} from '../src/infrastructure/legacy-trading-history';

const session: TradingSession = {
  id: 'session',
  instrumentId: 'gold',
  datasetId: 'csv',
  ticker: 'XAU/USD',
  startedAt: 1000,
  simulationStartTime: 1,
  initialBalance: 1000,
  balance: 1000,
  totalProfit: 0,
  tradeCount: 0,
};
const saved = buildRecoveredSimulation({
  session,
  instrument: {
    id: session.instrumentId,
    datasetId: session.datasetId,
    ticker: session.ticker,
    fileName: 'gold.csv',
    fileSize: 100,
    rowCount: 1000,
    firstTime: 1,
    lastTime: 1000,
    pointSize: 1,
    createdAt: 1,
  },
  trades: [],
  balanceHistory: [],
  savedAt: 1,
});

afterEach(() => mock.restore());

describe('local session drawings', () => {
  test('updates only drawing data on the existing session row', async () => {
    const update = spyOn(database.sessions, 'update').mockResolvedValue(1);
    await tradingHistory.saveSessionDrawings(session.id, '[{"id":"line"}]');
    expect(update).toHaveBeenCalledWith(session.id, {
      drawings: '[{"id":"line"}]',
    });
  });

  test('keeps an explicitly empty drawing set instead of restoring an older checkpoint', async () => {
    spyOn(database.sessions, 'get').mockResolvedValue({
      ...session,
      drawings: '[]',
    });
    const checkpoint = spyOn(
      database.suspendedSimulations,
      'get',
    ).mockResolvedValue({ ...saved, drawings: '[{"id":"old"}]' });
    expect(await tradingHistory.loadSessionDrawings(session.id)).toBe('[]');
    expect(checkpoint).not.toHaveBeenCalled();
  });

  test('reads old checkpoint drawings when no independent drawing data was stored', async () => {
    spyOn(database.sessions, 'get').mockResolvedValue(session);
    spyOn(database.suspendedSimulations, 'get').mockResolvedValue({
      ...saved,
      drawings: '[{"id":"old"}]',
    });
    expect(await tradingHistory.loadSessionDrawings(session.id)).toBe(
      '[{"id":"old"}]',
    );
  });

  test('overlays the latest drawings on a saved checkpoint without changing replay or account state', async () => {
    spyOn(database.sessions, 'get').mockResolvedValue({
      ...session,
      drawings: '[]',
    });
    spyOn(database.suspendedSimulations, 'get').mockResolvedValue({
      ...saved,
      drawings: '[{"id":"old"}]',
    });
    const restored = await tradingHistory.getSavedSimulation(session.id);
    expect(restored).toEqual({ ...saved, drawings: '[]' });
    expect(restored?.replay).toBe(saved.replay);
    expect(restored?.trading).toBe(saved.trading);
  });

  test('does not invent a checkpoint for sessions that only have drawings', async () => {
    spyOn(database.suspendedSimulations, 'get').mockResolvedValue(undefined);
    const read = spyOn(database.sessions, 'get');
    expect(await tradingHistory.getSavedSimulation(session.id)).toBeUndefined();
    expect(read).not.toHaveBeenCalled();
  });

  test.each([undefined, '[]'])(
    'preserves old checkpoint drawings before consuming it, without replacing newer session drawings: %s',
    async (drawings) => {
      spyOn(database, 'transaction').mockImplementation(
        (...args: unknown[]) => {
          const work = args.at(-1);
          if (typeof work !== 'function')
            throw new Error('Expected transaction callback.');
          return Dexie.Promise.resolve(work());
        },
      );
      spyOn(database.sessions, 'get').mockResolvedValue({
        ...session,
        drawings,
      });
      spyOn(database.suspendedSimulations, 'get').mockResolvedValue({
        ...saved,
        drawings: '[{"id":"checkpoint-line"}]',
      });
      const update = spyOn(database.sessions, 'update').mockResolvedValue(1);
      const remove = spyOn(
        database.suspendedSimulations,
        'delete',
      ).mockResolvedValue(undefined);
      await tradingHistory.claimSavedSimulation(session.id, saved.savedAt);
      if (drawings === undefined)
        expect(update).toHaveBeenCalledWith(session.id, {
          drawings: '[{"id":"checkpoint-line"}]',
        });
      else expect(update).not.toHaveBeenCalled();
      expect(remove).toHaveBeenCalledWith(session.id);
    },
  );

  test('rejects reads and writes for a missing session without recreating it', async () => {
    spyOn(database.sessions, 'get').mockResolvedValue(undefined);
    spyOn(database.sessions, 'update').mockResolvedValue(0);
    const put = spyOn(database.sessions, 'put');
    await expect(tradingHistory.loadSessionDrawings('missing')).rejects.toThrow(
      'Торговая сессия больше не существует.',
    );
    await expect(
      tradingHistory.saveSessionDrawings('missing', '[]'),
    ).rejects.toThrow('Торговая сессия больше не существует.');
    expect(put).not.toHaveBeenCalled();
  });
});
