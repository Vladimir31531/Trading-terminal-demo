import type { Instrument } from './market';
import type { SavedSimulation } from './saved-simulation';
import {
  validateSimulationInstruments,
  validateSimulationSettings,
} from './simulation';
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
  pointValues?: Readonly<Record<string, number>>;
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
  const instruments = session.instruments ?? [instrument];
  const byId = new Map(instruments.map((item) => [item.id, item]));
  if (
    instruments.some(
      (item) => !Number.isFinite(item.pointSize) || item.pointSize <= 0,
    )
  )
    throw new Error('У инструмента отсутствует корректный размер пункта.');
  if (!Number.isSafeInteger(savedAt) || savedAt < 0)
    throw new Error('Некорректное время восстановления.');
  if (
    trades.some(
      (trade) =>
        trade.sessionId !== session.id ||
        !byId.has(trade.instrumentId) ||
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
  const settings = session.simulationSettings ?? {
    startTime,
    endTime: instrument.lastTime,
    speed: 1,
  };
  if (session.instruments) validateSimulationInstruments(settings, instruments);
  else validateSimulationSettings(settings, instrument);
  let time = startTime;
  let nextTicket = 1;
  let balanceSequence = 0;
  const markers: TradeMarker[] = [];
  for (const [index, trade] of trades.entries()) {
    time = Math.max(time, trade.closedAt);
    nextTicket = Math.max(nextTicket, trade.ticket + 1);
    const orderId = trade.orderId ?? trade.id;
    const scope = session.instruments
      ? { instrumentId: trade.instrumentId }
      : {};
    markers.push(
      {
        id: `recovery-open-${index}`,
        ...scope,
        orderId,
        phase: 'open',
        time: trade.openedAt,
        price: trade.entryPrice,
        side: trade.side,
      },
      {
        id: `recovery-close-${index}`,
        ...scope,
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

  const values = new Map<string, number>();
  for (const item of instruments) {
    const value =
      input.pointValues?.[item.id] ??
      (item.id === instrument.id ? input.pointValuePer001 : undefined);
    if (value !== undefined && Number.isFinite(value) && value > 0)
      values.set(item.id, value);
  }
  if (values.size < instruments.length) {
    for (const trade of [...trades].sort(
      (left, right) =>
        right.closedAt - left.closedAt || right.ticket - left.ticket,
    )) {
      const market = byId.get(trade.instrumentId);
      if (!market || values.has(market.id)) continue;
      const unitProfit = calculateProfit(
        trade.side,
        trade.entryPrice,
        trade.exitPrice,
        market.pointSize,
        1,
        trade.volume,
      );
      const inferred = trade.profit / unitProfit;
      if (Number.isFinite(inferred) && inferred > 0) {
        values.set(market.id, inferred);
        if (values.size === instruments.length) break;
      }
    }
  }
  const activeInstrumentId = session.instruments
    ? (markers.find(
        (marker) => marker.phase === 'close' && marker.time === time,
      )?.instrumentId ?? instrument.id)
    : instrument.id;
  return {
    sessionId: session.id,
    instrument: { ...instrument },
    ...(session.instruments && { instruments: session.instruments }),
    settings,
    replay: {
      time,
      speed: settings.speed,
      delivered: trades.length > 0 || time > startTime,
      budget: 0,
    },
    trading: {
      snapshot: {
        sessionId: session.id,
        ...(session.instruments && { activeInstrumentId }),
        currentTime: time,
        balance: session.balance as number,
        orders: [],
        markers,
        pendingTradeReviews: [],
        finished: false,
      },
      pointValuePer001: values.get(activeInstrumentId) ?? 1,
      ...(session.instruments && {
        pointValues: Object.fromEntries(
          instruments.map(({ id }) => [id, values.get(id) ?? 1]),
        ),
      }),
      nextTicket,
      balanceSequence,
    },
    timeframe: '1m',
    tradeVolume: '0.01',
    savedAt,
  };
}
