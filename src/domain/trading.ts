import type { Instrument } from './market';
import type { SimulationSettings } from './simulation';

export type TradeSide = 'buy' | 'sell';
export type TradeKind = 'market' | 'limit';
export type TradeStatus = 'pending' | 'open';
export type TradeProtection = 'stopLoss' | 'takeProfit';
export type TradeCloseReason =
  | 'manual'
  | 'stop-loss'
  | 'take-profit'
  | 'simulation-end';

export interface TradeOrder {
  id: string;
  ticket: number;
  instrumentId: string;
  ticker: string;
  side: TradeSide;
  kind: TradeKind;
  status: TradeStatus;
  volume: number;
  price: number;
  currentPrice: number;
  profit: number;
  placedAt: number;
  openedAt?: number;
  stopLoss?: number;
  takeProfit?: number;
}

export type TradePhoto =
  | { name: string; blob: Blob; url?: never }
  | { name: string; url: string; blob?: never };

/** Optional on trades recorded before post-trade notes were introduced. */
export interface TradeReviewDetails {
  hesitated?: boolean;
  comment?: string;
  photo?: TradePhoto;
}

export interface ClosedTrade extends TradeReviewDetails {
  id: string;
  /** Missing on trades recorded before stable order/marker linkage was added. */
  orderId?: string;
  sessionId: string;
  ticket: number;
  instrumentId: string;
  ticker: string;
  side: TradeSide;
  kind: TradeKind;
  volume: number;
  entryPrice: number;
  exitPrice: number;
  openedAt: number;
  closedAt: number;
  profit: number;
  closeReason: TradeCloseReason;
  /** Missing on trades recorded before trade characteristics were introduced. */
  characteristics?: Record<string, string>;
}

export interface TradingSession {
  id: string;
  instrumentId: string;
  datasetId: string;
  ticker: string;
  /** Full selection including the primary instrument. Absent in legacy sessions. */
  instruments?: Instrument[];
  simulationSettings?: SimulationSettings;
  startedAt: number;
  endedAt?: number;
  tradeCount: number;
  totalProfit: number;
  /** Missing only in sessions created before demo-account balances were added. */
  initialBalance?: number;
  balance?: number;
  /** Replay timestamps, in seconds; startedAt/endedAt are wall-clock milliseconds. */
  simulationStartTime?: number;
  simulationEndTime?: number;
}

export type TradingSessionSummary = TradingSession;

export interface BalanceHistoryEntry {
  id: string;
  sessionId: string;
  sequence: number;
  time: number;
  kind: 'initial' | 'trade';
  change: number;
  balance: number;
  tradeId?: string;
}

/** Closed execution awaiting review, separate from the confirmed trade history. */
export interface PendingTradeReview {
  trade: ClosedTrade;
  balanceEntry: BalanceHistoryEntry;
}

export interface TradingSnapshot {
  sessionId: string;
  currentTime: number;
  balance: number;
  currentPrice?: number;
  activeInstrumentId?: string;
  /** Quotes at currentTime keyed by instrument ID. A gap has no entry. */
  currentPrices?: Record<string, number>;
  /** Last observed closes during gaps. Only used to position pending limits. */
  lastPrices?: Record<string, number>;
  orders: TradeOrder[];
  markers: TradeMarker[];
  /** Absent in checkpoints created before trade characteristics were introduced. */
  pendingTradeReviews?: PendingTradeReview[];
  error?: string;
  finished: boolean;
}

export function limitReferencePrice(
  snapshot: Pick<
    TradingSnapshot,
    'currentPrice' | 'activeInstrumentId' | 'lastPrices'
  >,
): number | undefined {
  const { currentPrice, activeInstrumentId, lastPrices } = snapshot;
  if (currentPrice !== undefined) return currentPrice;
  if (
    activeInstrumentId &&
    lastPrices &&
    Object.hasOwn(lastPrices, activeInstrumentId)
  )
    return lastPrices[activeInstrumentId];
}

export interface TradingCheckpoint {
  snapshot: TradingSnapshot;
  pointValuePer001: number;
  pointValues?: Record<string, number>;
  nextTicket: number;
  balanceSequence: number;
}

export interface TradeMarker {
  id: string;
  orderId: string;
  instrumentId?: string;
  phase: 'open' | 'close';
  time: number;
  price: number;
  side: TradeSide;
}

export interface ProtectionLevels {
  stopLoss?: number;
  takeProfit?: number;
}

export function validateInitialBalance(balance: number): void {
  if (!Number.isFinite(balance) || balance <= 0)
    throw new Error('Баланс демосчёта должен быть числом больше нуля.');
}

export function validateVolume(volume: number): void {
  if (!Number.isFinite(volume) || volume <= 0)
    throw new Error('Объём должен быть числом больше нуля.');
}

export function validatePrice(price: number, field = 'Цена'): void {
  if (!Number.isFinite(price) || price <= 0)
    throw new Error(`${field} должна быть числом больше нуля.`);
}

export function validateProtection(
  side: TradeSide,
  referencePrice: number,
  levels: ProtectionLevels,
): void {
  if (levels.stopLoss !== undefined)
    validatePrice(levels.stopLoss, 'Стоп-лосс');
  if (levels.takeProfit !== undefined)
    validatePrice(levels.takeProfit, 'Тейк-профит');
  if (side === 'buy') {
    if (levels.stopLoss !== undefined && levels.stopLoss >= referencePrice)
      throw new Error('Стоп-лосс BUY должен быть ниже цены входа.');
    if (levels.takeProfit !== undefined && levels.takeProfit <= referencePrice)
      throw new Error('Тейк-профит BUY должен быть выше цены входа.');
  } else {
    if (levels.stopLoss !== undefined && levels.stopLoss <= referencePrice)
      throw new Error('Стоп-лосс SELL должен быть выше цены входа.');
    if (levels.takeProfit !== undefined && levels.takeProfit >= referencePrice)
      throw new Error('Тейк-профит SELL должен быть ниже цены входа.');
  }
}

export function calculateProfit(
  side: TradeSide,
  entryPrice: number,
  currentPrice: number,
  pointSize: number,
  pointValuePer001: number,
  volume: number,
): number {
  const direction = side === 'buy' ? 1 : -1;
  const points = ((currentPrice - entryPrice) / pointSize) * direction;
  return points * pointValuePer001 * (volume / 0.01);
}
