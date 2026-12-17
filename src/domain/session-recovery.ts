import type { Instrument } from './market';
import type { SavedSimulation } from './saved-simulation';
import { validateSimulationSettings } from './simulation';
import {
  type BalanceHistoryEntry,
  type ClosedTrade,
  calculateProfit,
  type PendingTradeReview,
  type TradeMarker,
  type TradingSession,
  validateInitialBalance,
} from './trading';

export interface SessionRecoveryInput {
  session: TradingSession;
  instrument: Instrument;
  trades: readonly ClosedTrade[];
  balanceHistory: readonly BalanceHistoryEntry[];
  pendingReviews?: readonly PendingTradeReview[];
  pointValuePer001?: number;
  savedAt: number;
}

/** Only recorded executions are recoverable; unknown open orders stay absent. */
export function buildRecoveredSimulation(
  input: SessionRecoveryInput,
): SavedSimulation {
  const {
    session,
    instrument,
    trades,
    balanceHistory,
    pendingReviews = [],
    savedAt,
  } = input;
  if (session.endedAt !== undefined)
    throw new Error('Торговая сессия уже завершена.');
  if (pendingReviews.length)
    throw new Error('Сначала заполните характеристики ожидающих сделок.');
  validateInitialBalance(session.initialBalance ?? Number.NaN);
  if (!Number.isFinite(session.balance))
    throw new Error('В истории отсутствует сохранённый баланс сессии.');
  if (
    session.instrumentId !== instrument.id ||
    session.datasetId !== instrument.datasetId
  )
    throw new Error('Инструмент удалён или его CSV был заменён.');
  if (!Number.isFinite(instrument.pointSize) || instrument.pointSize <= 0)
    throw new Error('У инструмента отсутствует корректный размер пункта.');
  if (!Number.isSafeInteger(savedAt) || savedAt < 0)
    throw new Error('Некорректное время восстановления.');
  if (
    trades.some(
      (trade) =>
        trade.sessionId !== session.id ||
        trade.instrumentId !== instrument.id ||
        !Number.isSafeInteger(trade.ticket) ||
        trade.ticket < 1 ||
        !Number.isFinite(trade.closedAt) ||
        !Number.isFinite(trade.openedAt) ||
        trade.openedAt > trade.closedAt,
    )
  )
    throw new Error('История сделок не соответствует торговой сессии.');
  if (
    balanceHistory.some(
      (entry) =>
        entry.sessionId !== session.id ||
        !Number.isSafeInteger(entry.sequence) ||
        entry.sequence < 0 ||
        !Number.isFinite(entry.time),
    )
  )
    throw new Error('История баланса не соответствует торговой сессии.');

  const initial = balanceHistory.find((entry) => entry.kind === 'initial');
  const startTime =
    session.simulationStartTime ?? initial?.time ?? instrument.firstTime;
  const settings = { startTime, endTime: instrument.lastTime, speed: 1 };
  validateSimulationSettings(settings, instrument);
  let time = startTime;
  let nextTicket = 1;
  let balanceSequence = 0;
  const markers: TradeMarker[] = [];
  for (const [index, trade] of trades.entries()) {
    time = Math.max(time, trade.closedAt);
    nextTicket = Math.max(nextTicket, trade.ticket + 1);
    const orderId = trade.orderId ?? trade.id;
    markers.push(
      {
        id: `recovery-open-${index}`,
        orderId,
        phase: 'open',
        time: trade.openedAt,
        price: trade.entryPrice,
        side: trade.side,
      },
      {
        id: `recovery-close-${index}`,
        orderId,
        phase: 'close',
        time: trade.closedAt,
        price: trade.exitPrice,
        side: trade.side,
      },
    );
  }
  for (const entry of balanceHistory) {
    time = Math.max(time, entry.time);
    balanceSequence = Math.max(balanceSequence, entry.sequence);
  }
  if (!Number.isSafeInteger(nextTicket) || time >= settings.endTime)
    throw new Error(
      'После последней сохранённой точки в этом CSV нет данных для продолжения.',
    );

  let pointValuePer001 = input.pointValuePer001;
  if (!Number.isFinite(pointValuePer001) || (pointValuePer001 ?? 0) <= 0) {
    pointValuePer001 = undefined;
    for (const trade of [...trades].sort(
      (left, right) =>
        right.closedAt - left.closedAt || right.ticket - left.ticket,
    )) {
      const unitProfit = calculateProfit(
        trade.side,
        trade.entryPrice,
        trade.exitPrice,
        instrument.pointSize,
        1,
        trade.volume,
      );
      const inferred = trade.profit / unitProfit;
      if (Number.isFinite(inferred) && inferred > 0) {
        pointValuePer001 = inferred;
        break;
      }
    }
  }
  return {
    sessionId: session.id,
    instrument: { ...instrument },
    settings,
    replay: {
      time,
      speed: 1,
      delivered: trades.length > 0 || time > startTime,
      budget: 0,
    },
    trading: {
      snapshot: {
        sessionId: session.id,
        currentTime: time,
        balance: session.balance as number,
        orders: [],
        markers,
        pendingTradeReviews: [],
        finished: false,
      },
      pointValuePer001: pointValuePer001 ?? 1,
      nextTicket,
      balanceSequence,
    },
    timeframe: '1m',
    tradeVolume: '0.01',
    savedAt,
  };
}
