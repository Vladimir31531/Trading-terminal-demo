import Dexie, { liveQuery, type Table } from 'dexie';
import type { SavedSimulation } from '../domain/saved-simulation';
import {
  normalizeTradeCharacteristic,
  type TradeCharacteristic,
  validateTradeCharacteristicEdits,
  validateTradeCharacteristicSelections,
} from '../domain/trade-characteristics';
import {
  recalculateTradeDeletion,
  removeClosedTradeFromSnapshot,
} from '../domain/trade-deletion';
import type {
  BalanceHistoryEntry,
  ClosedTrade,
  PendingTradeReview,
  TradeReviewDetails,
  TradingSession,
  TradingSessionSummary,
} from '../domain/trading';

/** Kept on the existing row so legacy exports include drawings without a schema upgrade. */
type LocalTradingSession = TradingSession & { drawings?: string };

class TradingDatabase extends Dexie {
  sessions!: Table<LocalTradingSession, string>;
  trades!: Table<ClosedTrade, string>;
  balanceHistory!: Table<BalanceHistoryEntry, string>;
  suspendedSimulations!: Table<SavedSimulation, string>;
  tradeCharacteristics!: Table<TradeCharacteristic, string>;
  pendingTradeReviews!: Table<PendingTradeReview, string>;

  constructor() {
    super('terminal-demo-trading');
    this.version(1).stores({
      sessions: 'id, instrumentId, startedAt, endedAt',
      trades: 'id, sessionId, [sessionId+openedAt], instrumentId',
    });
    this.version(2).stores({
      sessions: 'id, instrumentId, startedAt, endedAt',
      trades: 'id, sessionId, [sessionId+openedAt], instrumentId',
      balanceHistory: 'id, sessionId, [sessionId+sequence]',
    });
    this.version(3).stores({
      sessions: 'id, instrumentId, startedAt, endedAt',
      trades: 'id, sessionId, [sessionId+openedAt], instrumentId',
      balanceHistory: 'id, sessionId, [sessionId+sequence]',
      suspendedSimulations: 'sessionId, savedAt',
    });
    this.version(4).stores({
      tradeCharacteristics: 'id, createdAt',
      pendingTradeReviews: 'trade.id, trade.sessionId',
    });
  }
}

const database = new TradingDatabase();

export { database as legacyTradingDatabase };

export const tradingHistory = {
  async loadSessionDrawings(sessionId: string): Promise<string | undefined> {
    const session = await database.sessions.get(sessionId);
    if (!session) throw new Error('Торговая сессия больше не существует.');
    return (
      session.drawings ??
      (await database.suspendedSimulations.get(sessionId))?.drawings
    );
  },

  async saveSessionDrawings(sessionId: string, json: string): Promise<void> {
    const changed = await database.sessions.update(sessionId, {
      drawings: json,
    });
    if (!changed) throw new Error('Торговая сессия больше не существует.');
  },

  watchCharacteristics(
    onChange: (characteristics: TradeCharacteristic[]) => void,
    onError: (cause: unknown) => void,
  ): () => void {
    const subscription = liveQuery(() =>
      database.tradeCharacteristics.orderBy('createdAt').toArray(),
    ).subscribe({ next: onChange, error: onError });
    return () => subscription.unsubscribe();
  },

  async saveCharacteristic(characteristic: TradeCharacteristic): Promise<void> {
    const normalized = normalizeTradeCharacteristic(characteristic);
    await database.transaction(
      'rw',
      database.tradeCharacteristics,
      async () => {
        const characteristics = await database.tradeCharacteristics.toArray();
        if (
          characteristics.some(
            (item) =>
              item.id !== normalized.id &&
              item.name.toLocaleLowerCase() ===
                normalized.name.toLocaleLowerCase(),
          )
        )
          throw new Error('Характеристика с таким названием уже существует.');
        await database.tradeCharacteristics.put(normalized);
      },
    );
  },

  async deleteCharacteristic(id: string): Promise<void> {
    // Recorded selections stay on their trades when a definition is removed.
    await database.tradeCharacteristics.delete(id);
  },

  async stageClosedTrade(review: PendingTradeReview): Promise<void> {
    const { trade, balanceEntry } = review;
    if (
      balanceEntry.sessionId !== trade.sessionId ||
      balanceEntry.tradeId !== trade.id
    )
      throw new Error('Запись баланса не соответствует закрытой сделке.');
    await database.transaction(
      'rw',
      database.sessions,
      database.trades,
      database.pendingTradeReviews,
      async () => {
        if (!(await database.sessions.get(trade.sessionId)))
          throw new Error('Торговая сессия больше не существует.');
        if (
          !(await database.trades.get(trade.id)) &&
          !(await database.pendingTradeReviews.get(trade.id))
        )
          await database.pendingTradeReviews.add(review);
      },
    );
  },

  watchPendingTradeReviews(
    onChange: (reviews: PendingTradeReview[]) => void,
    onError: (cause: unknown) => void,
  ): () => void {
    const subscription = liveQuery(async () => {
      const reviews = await database.pendingTradeReviews.toArray();
      return reviews.sort(
        (left, right) =>
          left.trade.sessionId.localeCompare(right.trade.sessionId) ||
          left.balanceEntry.sequence - right.balanceEntry.sequence,
      );
    }).subscribe({ next: onChange, error: onError });
    return () => subscription.unsubscribe();
  },

  async startSession(session: TradingSession): Promise<void> {
    const { initialBalance, simulationStartTime } = session;
    if (
      initialBalance === undefined ||
      !Number.isFinite(initialBalance) ||
      initialBalance <= 0 ||
      simulationStartTime === undefined ||
      !Number.isFinite(simulationStartTime)
    ) {
      throw new Error('Укажите начальный баланс и время начала симуляции.');
    }
    await database.transaction(
      'rw',
      database.sessions,
      database.balanceHistory,
      async () => {
        await database.sessions.add(session);
        await database.balanceHistory.add({
          id: crypto.randomUUID(),
          sessionId: session.id,
          sequence: 0,
          time: simulationStartTime,
          kind: 'initial',
          change: initialBalance,
          balance: initialBalance,
        });
      },
    );
  },

  async finishSession(sessionId: string, endedAt: number): Promise<void> {
    await database.transaction(
      'rw',
      database.sessions,
      database.suspendedSimulations,
      async () => {
        await database.sessions.update(sessionId, {
          endedAt: Date.now(),
          simulationEndTime: endedAt / 1000,
        });
        await database.suspendedSimulations.delete(sessionId);
      },
    );
  },

  async saveSimulation(saved: SavedSimulation): Promise<void> {
    await database.transaction(
      'rw',
      database.sessions,
      database.suspendedSimulations,
      async () => {
        const session = await database.sessions.get(saved.sessionId);
        if (!session) throw new Error('Торговая сессия больше не существует.');
        if (session.endedAt !== undefined)
          throw new Error('Завершённую торговую сессию нельзя приостановить.');
        if (
          saved.trading.snapshot.sessionId !== session.id ||
          saved.instrument.id !== session.instrumentId ||
          saved.instrument.datasetId !== session.datasetId
        ) {
          throw new Error(
            'Состояние симуляции не соответствует торговой сессии.',
          );
        }
        await database.suspendedSimulations.put(saved);
      },
    );
  },

  async getSavedSimulation(
    sessionId: string,
  ): Promise<SavedSimulation | undefined> {
    const saved = await database.suspendedSimulations.get(sessionId);
    if (!saved) return;
    const session = await database.sessions.get(sessionId);
    return session?.drawings === undefined
      ? saved
      : { ...saved, drawings: session.drawings };
  },

  watchSavedSimulations(
    onChange: (simulations: SavedSimulation[]) => void,
    onError: (cause: unknown) => void,
  ): () => void {
    const subscription = liveQuery(() =>
      database.suspendedSimulations.orderBy('savedAt').reverse().toArray(),
    ).subscribe({ next: onChange, error: onError });
    return () => subscription.unsubscribe();
  },

  async claimSavedSimulation(
    sessionId: string,
    savedAt: number,
  ): Promise<void> {
    await database.transaction(
      'rw',
      database.sessions,
      database.suspendedSimulations,
      async () => {
        const saved = await database.suspendedSimulations.get(sessionId);
        const session = await database.sessions.get(sessionId);
        if (!saved || saved.savedAt !== savedAt) {
          throw new Error(
            'Симуляция уже продолжена или сохранена в другой вкладке. Обновите список.',
          );
        }
        if (!session || session.endedAt !== undefined)
          throw new Error('Торговая сессия уже завершена или удалена.');
        if (session.drawings === undefined && saved.drawings !== undefined)
          await database.sessions.update(sessionId, {
            drawings: saved.drawings,
          });
        await database.suspendedSimulations.delete(sessionId);
      },
    );
  },

  async saveClosedTrade(
    trade: ClosedTrade,
    entry: BalanceHistoryEntry,
  ): Promise<void> {
    if (entry.sessionId !== trade.sessionId || entry.tradeId !== trade.id) {
      throw new Error('Запись баланса не соответствует закрытой сделке.');
    }
    await database.transaction(
      'rw',
      database.sessions,
      database.trades,
      database.balanceHistory,
      database.pendingTradeReviews,
      database.tradeCharacteristics,
      async () => {
        const session = await database.sessions.get(trade.sessionId);
        if (!session) throw new Error('Торговая сессия больше не существует.');
        if (await database.trades.get(trade.id)) {
          await database.pendingTradeReviews.delete(trade.id);
          return;
        }
        const pending = await database.pendingTradeReviews.get(trade.id);
        if (!pending || pending.trade.sessionId !== trade.sessionId)
          throw new Error(
            'Сделка уже удалена или больше не ожидает сохранения.',
          );
        if (trade.characteristics !== undefined)
          validateTradeCharacteristicSelections(
            await database.tradeCharacteristics.toArray(),
            trade.characteristics,
          );
        await database.trades.add(trade);
        await database.balanceHistory.add(entry);
        await database.sessions.update(trade.sessionId, {
          tradeCount: session.tradeCount + 1,
          totalProfit: session.totalProfit + trade.profit,
          balance: entry.balance,
        });
        await database.pendingTradeReviews.delete(trade.id);
      },
    );
  },

  async updateClosedTradeReview(
    sessionId: string,
    tradeId: string,
    selections: Record<string, string>,
    details: TradeReviewDetails,
  ): Promise<void> {
    await database.transaction(
      'rw',
      database.trades,
      database.tradeCharacteristics,
      async () => {
        const trade = await database.trades.get(tradeId);
        if (!trade || trade.sessionId !== sessionId)
          throw new Error('Сделка больше не существует.');
        const characteristics = await database.tradeCharacteristics.toArray();
        validateTradeCharacteristicEdits(
          characteristics,
          selections,
          trade.characteristics ?? {},
        );
        const updatedSelections = { ...trade.characteristics, ...selections };
        for (const item of characteristics) {
          if (selections[item.id] === '') delete updatedSelections[item.id];
        }
        const updated: ClosedTrade = {
          ...trade,
          characteristics: updatedSelections,
          comment: details.comment?.trim() || undefined,
          photo: details.photo,
        };
        if (details.hesitated !== undefined)
          updated.hesitated = details.hesitated;
        await database.trades.put(updated);
      },
    );
  },

  async deleteClosedTrade(
    sessionId: string,
    tradeId: string,
  ): Promise<ClosedTrade | undefined> {
    return database.transaction(
      'rw',
      database.sessions,
      database.trades,
      database.balanceHistory,
      database.suspendedSimulations,
      database.pendingTradeReviews,
      async () => {
        const removed = await database.trades.get(tradeId);
        if (!removed || removed.sessionId !== sessionId) return;
        const session = await database.sessions.get(sessionId);
        if (!session) throw new Error('Торговая сессия больше не существует.');
        const [trades, entries, saved, reviews] = await Promise.all([
          database.trades.where('sessionId').equals(sessionId).toArray(),
          database.balanceHistory
            .where('sessionId')
            .equals(sessionId)
            .toArray(),
          database.suspendedSimulations.get(sessionId),
          database.pendingTradeReviews
            .where('trade.sessionId')
            .equals(sessionId)
            .toArray(),
        ]);
        const updated = recalculateTradeDeletion(
          session,
          removed,
          trades.filter((trade) => trade.id !== tradeId),
          entries,
        );
        await database.trades.delete(tradeId);
        await database.balanceHistory.bulkDelete(
          entries
            .filter((entry) => entry.tradeId === tradeId)
            .map((entry) => entry.id),
        );
        if (updated.balanceHistory.length)
          await database.balanceHistory.bulkPut(updated.balanceHistory);
        await database.sessions.put(updated.session);
        await database.pendingTradeReviews.delete(tradeId);
        const remainingReviews = reviews
          .filter((review) => review.trade.id !== tradeId)
          .map((review) => ({
            ...review,
            balanceEntry: {
              ...review.balanceEntry,
              balance: review.balanceEntry.balance - removed.profit,
            },
          }));
        if (remainingReviews.length)
          await database.pendingTradeReviews.bulkPut(remainingReviews);
        if (saved) {
          await database.suspendedSimulations.put({
            ...saved,
            trading: {
              ...saved.trading,
              snapshot: removeClosedTradeFromSnapshot(
                saved.trading.snapshot,
                removed,
              ),
            },
            // A prepared resume must not claim its now-stale snapshot.
            savedAt: Math.max(Date.now(), saved.savedAt + 1),
          });
        }
        return removed;
      },
    );
  },

  watchSessions(
    onChange: (sessions: TradingSessionSummary[]) => void,
    onError: (cause: unknown) => void,
  ): () => void {
    const subscription = liveQuery(() =>
      database.sessions.orderBy('startedAt').reverse().toArray(),
    ).subscribe({ next: onChange, error: onError });
    return () => subscription.unsubscribe();
  },

  async getSession(id: string): Promise<TradingSession | undefined> {
    return database.sessions.get(id);
  },

  watchTrades(
    sessionId: string,
    onChange: (trades: ClosedTrade[]) => void,
    onError: (cause: unknown) => void,
  ): () => void {
    const subscription = liveQuery(() =>
      database.trades
        .where('[sessionId+openedAt]')
        .between([sessionId, Dexie.minKey], [sessionId, Dexie.maxKey])
        .sortBy('openedAt'),
    ).subscribe({
      next: (trades) =>
        onChange(
          trades.sort(
            (left, right) =>
              left.openedAt - right.openedAt || left.ticket - right.ticket,
          ),
        ),
      error: onError,
    });
    return () => subscription.unsubscribe();
  },

  watchBalanceHistory(
    sessionId: string,
    onChange: (entries: BalanceHistoryEntry[]) => void,
    onError: (cause: unknown) => void,
  ): () => void {
    const subscription = liveQuery(() =>
      database.balanceHistory
        .where('[sessionId+sequence]')
        .between([sessionId, Dexie.minKey], [sessionId, Dexie.maxKey])
        .toArray(),
    ).subscribe({ next: onChange, error: onError });
    return () => subscription.unsubscribe();
  },

  async deleteSession(sessionId: string): Promise<void> {
    await database.transaction(
      'rw',
      database.sessions,
      database.trades,
      database.balanceHistory,
      database.suspendedSimulations,
      database.pendingTradeReviews,
      async () => {
        await database.trades.where('sessionId').equals(sessionId).delete();
        await database.balanceHistory
          .where('sessionId')
          .equals(sessionId)
          .delete();
        await database.suspendedSimulations.delete(sessionId);
        await database.pendingTradeReviews
          .where('trade.sessionId')
          .equals(sessionId)
          .delete();
        await database.sessions.delete(sessionId);
      },
    );
  },
};
