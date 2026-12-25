import type { SQL } from 'bun';
import { type Instrument, TIMEFRAMES } from '../../src/domain/market';
import type {
  SavedSimulation,
  SessionRecovery,
} from '../../src/domain/saved-simulation';
import { buildRecoveredSimulation } from '../../src/domain/session-recovery';
import {
  type SimulationSettings,
  validateSimulationInstruments,
  validateSimulationSettings,
} from '../../src/domain/simulation';
import {
  normalizeTradeCharacteristic,
  type TradeCharacteristic,
  validateTradeCharacteristicEdits,
  validateTradeCharacteristicSelections,
} from '../../src/domain/trade-characteristics';
import {
  recalculateTradeDeletion,
  removeClosedTradeFromSnapshot,
} from '../../src/domain/trade-deletion';
import type {
  BalanceHistoryEntry,
  ClosedTrade,
  PendingTradeReview,
  TradingSession,
} from '../../src/domain/trading';
import { HttpError } from '../http-error';
import { PostgresMarketStore } from './market-store';

const PHOTO_PART_BYTES = 750 * 1024;
const JSON_BYTES = 3 * 1024 * 1024;
const DRAWINGS_BYTES = 2 * 1024 * 1024;
const PAGE_SIZE = 200;
type Document = Record<string, unknown>;
type StoredTrade = Omit<ClosedTrade, 'photo'> & {
  photo?: { name: string; url: string };
};
type Row<T> = { payload: T };
type LegacyTable =
  | 'sessions'
  | 'trades'
  | 'balanceHistory'
  | 'suspendedSimulations'
  | 'tradeCharacteristics'
  | 'pendingTradeReviews';

type LegacyRecords = {
  sessions: TradingSession;
  trades: StoredTrade;
  balanceHistory: BalanceHistoryEntry;
  suspendedSimulations: SavedSimulation;
  tradeCharacteristics: TradeCharacteristic;
  pendingTradeReviews: PendingTradeReview;
};
type LegacyBatch = {
  [Table in LegacyTable]: { table: Table; records: LegacyRecords[Table][] };
}[LegacyTable];
export interface LegacyConflict {
  table: LegacyTable;
  id: string;
  reason: string;
}
export interface LegacyCheckResult {
  conflicts: LegacyConflict[];
}

export interface ClosedTradeReviewChanges {
  hesitated?: boolean;
  comment?: string;
  photo?: { mode: 'keep' | 'remove' } | { mode: 'replace'; uploadId: string };
}

function check(condition: unknown, message: string): asserts condition {
  if (!condition) throw new HttpError(400, message);
}

function object(value: unknown): Document {
  check(
    value && typeof value === 'object' && !Array.isArray(value),
    'Ожидается JSON-объект.',
  );
  return value as Document;
}

function id(value: unknown): string {
  check(
    typeof value === 'string' && value.trim() && value.length <= 200,
    'Некорректный идентификатор.',
  );
  return value;
}

function finite(value: unknown): value is number {
  return typeof value === 'number' && Number.isFinite(value);
}

function integer(value: unknown): value is number {
  return finite(value) && Number.isSafeInteger(value) && value >= 0;
}

function drawingsValue(value: unknown): string {
  check(typeof value === 'string', 'Некорректные данные рисунков.');
  if (Buffer.byteLength(value) > DRAWINGS_BYTES)
    throw new HttpError(413, 'Данные рисунков превышают 2 МиБ.');
  try {
    if (!Array.isArray(JSON.parse(value))) throw new Error();
  } catch {
    throw new HttpError(400, 'Некорректные данные рисунков.');
  }
  return value;
}

function instrumentValue(value: unknown): Instrument {
  const instrument = object(value);
  id(instrument.id);
  id(instrument.datasetId);
  check(
    finite(instrument.firstTime) &&
      finite(instrument.lastTime) &&
      instrument.firstTime <= instrument.lastTime &&
      finite(instrument.pointSize) &&
      instrument.pointSize > 0,
    'Некорректный инструмент сохранения.',
  );
  return instrument as unknown as Instrument;
}

function simulationInstruments(
  value: unknown,
  settings: Document,
  primaryId: string,
  datasetId: string,
): Instrument[] {
  check(Array.isArray(value), 'Некорректный список инструментов симуляции.');
  const instruments = value.map(instrumentValue);
  check(
    instruments[0]?.id === primaryId &&
      instruments[0]?.datasetId === datasetId &&
      instruments.every(
        ({ ticker }) => typeof ticker === 'string' && ticker.trim(),
      ),
    'Инструменты не соответствуют торговой сессии.',
  );
  try {
    validateSimulationInstruments(
      settings as unknown as SimulationSettings,
      instruments,
    );
  } catch (cause) {
    throw new HttpError(
      400,
      cause instanceof Error
        ? cause.message
        : 'Некорректные параметры симуляции.',
    );
  }
  return instruments;
}

function matchesSession(
  session: TradingSession,
  saved: SavedSimulation,
): boolean {
  if (
    session.instrumentId !== saved.instrument.id ||
    session.datasetId !== saved.instrument.datasetId
  )
    return false;
  if (!session.instruments) return !saved.instruments;
  return (
    session.simulationSettings?.startTime === saved.settings.startTime &&
    session.simulationSettings.endTime === saved.settings.endTime &&
    session.instruments.length === saved.instruments?.length &&
    session.instruments.every((item, index) => {
      const other = saved.instruments?.[index];
      return (
        other?.id === item.id &&
        other.datasetId === item.datasetId &&
        other.firstTime === item.firstTime &&
        other.lastTime === item.lastTime &&
        other.pointSize === item.pointSize
      );
    })
  );
}

function checkTradeInstrument(
  session: TradingSession,
  trade: ClosedTrade,
): void {
  check(
    session.instruments?.some((item) => item.id === trade.instrumentId) ??
      session.instrumentId === trade.instrumentId,
    'Сделка не соответствует инструменту сессии.',
  );
}

function sessionValue(value: unknown, legacy = false): TradingSession {
  const data = object(value);
  id(data.id);
  id(data.instrumentId);
  id(data.datasetId);
  check(
    typeof data.ticker === 'string' && data.ticker.trim(),
    'Укажите тикер.',
  );
  check(
    finite(data.startedAt) &&
      integer(data.tradeCount) &&
      finite(data.totalProfit),
    'Некорректные данные торговой сессии.',
  );
  check(
    data.endedAt === undefined || finite(data.endedAt),
    'Некорректное время завершения.',
  );
  check(
    data.initialBalance === undefined ||
      (finite(data.initialBalance) && data.initialBalance > 0),
    'Некорректный начальный баланс.',
  );
  check(
    data.balance === undefined || finite(data.balance),
    'Некорректный баланс.',
  );
  check(
    data.simulationStartTime === undefined || finite(data.simulationStartTime),
    'Некорректное время симуляции.',
  );
  check(
    data.simulationEndTime === undefined || finite(data.simulationEndTime),
    'Некорректное время симуляции.',
  );
  if (data.instruments !== undefined) {
    const settings = object(data.simulationSettings);
    simulationInstruments(
      data.instruments,
      settings,
      id(data.instrumentId),
      id(data.datasetId),
    );
    check(
      settings.startTime === data.simulationStartTime,
      'Начало симуляции не соответствует торговой сессии.',
    );
  }
  if (!legacy)
    check(
      data.initialBalance !== undefined &&
        data.simulationStartTime !== undefined &&
        data.tradeCount === 0 &&
        data.totalProfit === 0 &&
        data.endedAt === undefined,
      'Укажите начальный баланс и время новой сессии.',
    );
  return data as unknown as TradingSession;
}

function tradeValue(value: unknown): StoredTrade {
  const data = object(value);
  id(data.id);
  id(data.sessionId);
  id(data.instrumentId);
  check(
    typeof data.ticker === 'string' && data.ticker.trim(),
    'Укажите тикер.',
  );
  check(
    integer(data.ticket) &&
      data.ticket > 0 &&
      (data.side === 'buy' || data.side === 'sell') &&
      (data.kind === 'market' || data.kind === 'limit'),
    'Некорректная сделка.',
  );
  check(
    finite(data.volume) &&
      data.volume > 0 &&
      finite(data.entryPrice) &&
      data.entryPrice > 0 &&
      finite(data.exitPrice) &&
      data.exitPrice > 0 &&
      finite(data.openedAt) &&
      finite(data.closedAt) &&
      data.closedAt >= data.openedAt &&
      finite(data.profit),
    'Некорректные цены, объём или время сделки.',
  );
  check(
    ['manual', 'stop-loss', 'take-profit', 'simulation-end'].includes(
      String(data.closeReason),
    ),
    'Некорректная причина закрытия.',
  );
  if (data.orderId !== undefined) id(data.orderId);
  if (data.characteristics !== undefined)
    check(
      Object.values(object(data.characteristics)).every(
        (item) => typeof item === 'string',
      ),
      'Некорректные характеристики сделки.',
    );
  check(
    data.hesitated === undefined || typeof data.hesitated === 'boolean',
    'Некорректный ответ «Сомневался?».',
  );
  check(
    data.comment === undefined || typeof data.comment === 'string',
    'Некорректный комментарий.',
  );
  if (data.photo !== undefined) {
    const photo = object(data.photo);
    const photoUrl = `/api/history/photos/${encodeURIComponent(String(data.id))}`;
    check(
      typeof photo.name === 'string' &&
        photo.name.length > 0 &&
        photo.url === photoUrl &&
        !('blob' in photo),
      'Передайте фото отдельной загрузкой и укажите ссылку этой сделки.',
    );
    data.photo = {
      ...photo,
      name: photo.name,
      url: photoUrl,
    };
  }
  return data as unknown as StoredTrade;
}

function balanceValue(value: unknown): BalanceHistoryEntry {
  const data = object(value);
  id(data.id);
  id(data.sessionId);
  check(
    integer(data.sequence) &&
      finite(data.time) &&
      finite(data.change) &&
      finite(data.balance),
    'Некорректная запись баланса.',
  );
  check(
    data.kind === 'initial' || data.kind === 'trade',
    'Некорректная операция баланса.',
  );
  if (data.tradeId !== undefined) id(data.tradeId);
  check(
    data.kind !== 'trade' ||
      (typeof data.tradeId === 'string' && data.sequence > 0),
    'Сделка не указана в записи баланса.',
  );
  return data as unknown as BalanceHistoryEntry;
}

function reviewValue(value: unknown, legacy = false): PendingTradeReview {
  const data = object(value);
  const trade = tradeValue(data.trade);
  const balanceEntry = balanceValue(data.balanceEntry);
  check(
    balanceEntry.sessionId === trade.sessionId &&
      balanceEntry.tradeId === trade.id &&
      balanceEntry.kind === 'trade' &&
      balanceEntry.change === trade.profit &&
      balanceEntry.time === trade.closedAt,
    'Запись баланса не соответствует закрытой сделке.',
  );
  check(
    legacy || trade.photo === undefined,
    'Фото прикрепляется при подтверждении сделки.',
  );
  return { ...data, trade, balanceEntry } as PendingTradeReview;
}

function characteristicValue(value: unknown): TradeCharacteristic {
  const data = object(value);
  id(data.id);
  check(
    typeof data.name === 'string' &&
      Array.isArray(data.values) &&
      data.values.every((item) => typeof item === 'string') &&
      finite(data.createdAt),
    'Некорректная характеристика.',
  );
  try {
    return normalizeTradeCharacteristic(data as unknown as TradeCharacteristic);
  } catch (cause) {
    throw new HttpError(
      400,
      cause instanceof Error ? cause.message : 'Некорректная характеристика.',
    );
  }
}

function checkpointValue(value: unknown, legacy = false): SavedSimulation {
  const data = object(value);
  id(data.sessionId);
  const instrument = instrumentValue(data.instrument);
  const settings = object(data.settings);
  const replay = object(data.replay);
  const trading = object(data.trading);
  const snapshot = object(trading.snapshot);
  check(
    integer(data.savedAt) &&
      TIMEFRAMES.includes(data.timeframe as (typeof TIMEFRAMES)[number]) &&
      typeof data.tradeVolume === 'string',
    'Некорректное сохранение симуляции.',
  );
  const instruments =
    data.instruments === undefined
      ? [instrument]
      : simulationInstruments(
          data.instruments,
          settings,
          instrument.id,
          instrument.datasetId,
        );
  const byId = new Map(instruments.map((item) => [item.id, item]));
  if (data.tradeVolumes !== undefined) {
    check(
      Object.entries(object(data.tradeVolumes)).every(
        ([key, value]) =>
          byId.has(key) &&
          typeof value === 'string' &&
          Number.isFinite(Number(value)) &&
          Number(value) > 0,
      ),
      'Некорректные объёмы сделок инструментов.',
    );
  }
  if (data.instruments === undefined) {
    try {
      validateSimulationSettings(
        settings as unknown as SimulationSettings,
        instrument,
      );
    } catch (cause) {
      throw new HttpError(
        400,
        cause instanceof Error
          ? cause.message
          : 'Некорректный период симуляции.',
      );
    }
  }
  check(
    finite(replay.time) &&
      finite(replay.speed) &&
      replay.speed > 0 &&
      typeof replay.delivered === 'boolean' &&
      finite(replay.budget) &&
      replay.budget >= 0,
    'Некорректное состояние воспроизведения.',
  );
  check(
    snapshot.sessionId === data.sessionId &&
      snapshot.currentTime === replay.time &&
      finite(snapshot.balance) &&
      snapshot.finished === false &&
      Array.isArray(snapshot.orders) &&
      Array.isArray(snapshot.markers),
    'Некорректное состояние торговли.',
  );
  check(
    integer(trading.nextTicket) &&
      trading.nextTicket > 0 &&
      integer(trading.balanceSequence) &&
      finite(trading.pointValuePer001) &&
      trading.pointValuePer001 > 0,
    'Некорректные параметры торговли.',
  );
  check(
    data.drawings === undefined || typeof data.drawings === 'string',
    'Некорректные объекты графика.',
  );
  check(
    snapshot.pendingTradeReviews === undefined ||
      (Array.isArray(snapshot.pendingTradeReviews) &&
        (legacy || snapshot.pendingTradeReviews.length === 0)),
    'Сначала заполните характеристики закрытых сделок.',
  );
  if (legacy && Array.isArray(snapshot.pendingTradeReviews)) {
    const pending = snapshot.pendingTradeReviews
      .map((item) => reviewValue(item, true))
      .sort(
        (left, right) =>
          left.balanceEntry.sequence - right.balanceEntry.sequence,
      );
    const ids = new Set<string>();
    const sequences = new Set<number>();
    for (const review of pending) {
      check(
        review.trade.sessionId === data.sessionId &&
          byId.has(review.trade.instrumentId) &&
          review.trade.closedAt <= (replay.time as number) &&
          review.trade.ticket < (trading.nextTicket as number) &&
          review.balanceEntry.sequence <= (trading.balanceSequence as number) &&
          !ids.has(review.trade.id) &&
          !sequences.has(review.balanceEntry.sequence),
        'Ожидающая сделка не соответствует сохранению симуляции.',
      );
      ids.add(review.trade.id);
      sequences.add(review.balanceEntry.sequence);
    }
    snapshot.pendingTradeReviews = pending;
  }
  check(
    (replay.time as number) >= (settings.startTime as number) &&
      (replay.time as number) <= (settings.endTime as number),
    'Время сохранения выходит за период симуляции.',
  );
  check(
    snapshot.currentPrice === undefined ||
      (finite(snapshot.currentPrice) && snapshot.currentPrice > 0),
    'Некорректная текущая цена.',
  );
  if (data.instruments !== undefined) {
    const activeId = id(snapshot.activeInstrumentId);
    const values = object(trading.pointValues);
    const prices = object(snapshot.currentPrices ?? {});
    const lastPrices = object(snapshot.lastPrices ?? {});
    check(
      byId.has(activeId) &&
        Object.keys(values).length === instruments.length &&
        Object.entries(values).every(
          ([key, value]) => byId.has(key) && finite(value) && value > 0,
        ) &&
        values[activeId] === trading.pointValuePer001,
      'Некорректные цены пункта инструментов.',
    );
    check(
      Object.keys(lastPrices).every((key) => !Object.hasOwn(prices, key)) &&
        [...Object.entries(prices), ...Object.entries(lastPrices)].every(
          ([key, value]) => {
            const item = byId.get(key);
            return (
              item &&
              item.firstTime <= (replay.time as number) &&
              Math.ceil(item.lastTime) >= (replay.time as number) &&
              finite(value) &&
              value > 0
            );
          },
        ) &&
        prices[activeId] === snapshot.currentPrice,
      'Некорректные котировки инструментов.',
    );
  }
  const orderIds = new Set<string>();
  const tickets = new Set<number>();
  for (const value of snapshot.orders) {
    const order = object(value);
    const orderId = id(order.id);
    check(
      !orderIds.has(orderId) &&
        integer(order.ticket) &&
        order.ticket > 0 &&
        order.ticket < (trading.nextTicket as number) &&
        !tickets.has(order.ticket),
      'Некорректный номер или повторный ордер.',
    );
    orderIds.add(orderId);
    tickets.add(order.ticket);
    check(
      byId.has(id(order.instrumentId)) &&
        typeof order.ticker === 'string' &&
        ['buy', 'sell'].includes(String(order.side)) &&
        ['market', 'limit'].includes(String(order.kind)) &&
        ['pending', 'open'].includes(String(order.status)),
      'Некорректный ордер сохранения.',
    );
    check(
      finite(order.volume) &&
        order.volume > 0 &&
        finite(order.price) &&
        order.price > 0 &&
        finite(order.currentPrice) &&
        order.currentPrice > 0 &&
        finite(order.profit) &&
        finite(order.placedAt),
      'Некорректные цены или объём ордера.',
    );
    check(
      order.openedAt === undefined || finite(order.openedAt),
      'Некорректное время открытия ордера.',
    );
    for (const level of [order.stopLoss, order.takeProfit])
      check(
        level === undefined || (finite(level) && level > 0),
        'Некорректная защита ордера.',
      );
  }
  for (const value of snapshot.markers) {
    const marker = object(value);
    id(marker.id);
    id(marker.orderId);
    check(
      (data.instruments === undefined || byId.has(id(marker.instrumentId))) &&
        ['open', 'close'].includes(String(marker.phase)) &&
        ['buy', 'sell'].includes(String(marker.side)) &&
        finite(marker.time) &&
        finite(marker.price) &&
        marker.price > 0,
      'Некорректная отметка сделки.',
    );
  }
  return data as unknown as SavedSimulation;
}

function legacyBatch(value: unknown): LegacyBatch {
  const batch = object(value);
  check(
    Array.isArray(batch.records) && batch.records.length <= PAGE_SIZE,
    'Передавайте не более 200 записей за раз.',
  );
  const records = batch.records;
  switch (batch.table) {
    case 'sessions':
      return {
        table: batch.table,
        records: records.map((row) => sessionValue(row, true)),
      };
    case 'trades':
      return { table: batch.table, records: records.map(tradeValue) };
    case 'balanceHistory':
      return { table: batch.table, records: records.map(balanceValue) };
    case 'tradeCharacteristics':
      return { table: batch.table, records: records.map(characteristicValue) };
    case 'pendingTradeReviews':
      return {
        table: batch.table,
        records: records.map((row) => reviewValue(row, true)),
      };
    case 'suspendedSimulations':
      return {
        table: batch.table,
        records: records.map((row) => checkpointValue(row, true)),
      };
    default:
      throw new HttpError(400, 'Неизвестная таблица переноса.');
  }
}

function json(value: unknown): Response {
  return Response.json(value ?? null, {
    headers: { 'Cache-Control': 'no-store' },
  });
}

export class PostgresTradingStore {
  constructor(
    private readonly sql: SQL,
    private readonly ownerId: string,
  ) {
    if (!ownerId) throw new HttpError(401, 'Требуется вход в приложение.');
  }

  private async lockedSession(
    tx: SQL,
    sessionId: string,
  ): Promise<TradingSession> {
    const rows = await tx<
      Row<TradingSession>[]
    >`SELECT payload FROM terminal_sessions WHERE owner_id = ${this.ownerId} AND id = ${sessionId} FOR UPDATE`;
    if (!rows[0])
      throw new HttpError(404, 'Торговая сессия больше не существует.');
    return rows[0].payload;
  }

  /** Lock all selected CSV bindings in one query, in a stable order. */
  private async lockInstruments(
    tx: SQL,
    instruments: Instrument[],
  ): Promise<void> {
    const rows = await tx<
      Pick<Instrument, 'id' | 'datasetId' | 'firstTime' | 'lastTime'>[]
    >`
      SELECT i.id, i.dataset_id AS "datasetId", d.first_time AS "firstTime", d.last_time AS "lastTime"
      FROM market_instruments i JOIN market_datasets d ON d.owner_id=i.owner_id AND d.id=i.dataset_id
      WHERE i.owner_id=${this.ownerId} AND i.id IN ${tx(instruments.map(({ id }) => id))} AND d.status='ready'
      ORDER BY i.id FOR SHARE OF i`;
    const byId = new Map(rows.map((item) => [item.id, item]));
    for (const item of instruments) {
      const actual = byId.get(item.id);
      if (
        actual?.datasetId !== item.datasetId ||
        actual.firstTime !== item.firstTime ||
        actual.lastTime !== item.lastTime
      )
        throw new HttpError(409, 'Инструмент удалён или его CSV был заменён.');
    }
  }

  async getSession(sessionId: string): Promise<TradingSession | undefined> {
    const rows = await this.sql<
      Row<TradingSession>[]
    >`SELECT payload FROM terminal_sessions WHERE owner_id = ${this.ownerId} AND id = ${id(sessionId)}`;
    return rows[0]?.payload;
  }

  async getSavedSimulation(
    sessionId: string,
  ): Promise<SavedSimulation | undefined> {
    const state = await this.sessionDrawingState(this.sql, id(sessionId));
    if (!state?.checkpoint) return undefined;
    return state.drawings === null
      ? state.checkpoint
      : { ...state.checkpoint, drawings: state.drawings };
  }

  private async sessionDrawingState(sql: SQL, sessionId: string) {
    const [state] = await sql<
      { checkpoint: SavedSimulation | null; drawings: string | null }[]
    >`
      SELECT c.payload AS checkpoint,
        COALESCE(d.json, CASE WHEN jsonb_typeof(s.payload->'drawings')='string' THEN s.payload->>'drawings' END, c.payload->>'drawings') AS drawings
      FROM terminal_sessions s
      LEFT JOIN terminal_session_drawings d ON d.owner_id=s.owner_id AND d.session_id=s.id
      LEFT JOIN terminal_checkpoints c ON c.owner_id=s.owner_id AND c.session_id=s.id
      WHERE s.owner_id=${this.ownerId} AND s.id=${sessionId}`;
    return state;
  }

  private async seedSessionDrawings(
    sql: SQL,
    sessionIds: readonly string[],
  ): Promise<void> {
    const ids = [...new Set(sessionIds)].sort();
    if (!ids.length) return;
    // Use the same session-before-drawings lock order as live autosave.
    await sql`SELECT id FROM terminal_sessions WHERE owner_id=${this.ownerId} AND id IN ${sql(ids)} ORDER BY id FOR UPDATE`;
    await sql`
      INSERT INTO terminal_session_drawings (owner_id,session_id,json)
      SELECT owner_id,session_id,json FROM (
        SELECT s.owner_id,s.id AS session_id,
          COALESCE(CASE WHEN jsonb_typeof(s.payload->'drawings')='string' THEN s.payload->>'drawings' END,c.payload->>'drawings') AS json
        FROM terminal_sessions s LEFT JOIN terminal_checkpoints c ON c.owner_id=s.owner_id AND c.session_id=s.id
        WHERE s.owner_id=${this.ownerId} AND s.id IN ${sql(ids)}
      ) legacy WHERE json IS NOT NULL
      ON CONFLICT (owner_id,session_id) DO NOTHING`;
  }

  async loadSessionDrawings(sessionId: string): Promise<string | undefined> {
    const state = await this.sessionDrawingState(this.sql, id(sessionId));
    if (!state)
      throw new HttpError(404, 'Торговая сессия больше не существует.');
    return state.drawings ?? undefined;
  }

  async saveSessionDrawings(sessionId: string, value: string): Promise<void> {
    id(sessionId);
    const json = drawingsValue(value);
    await this.sql.begin(async (tx) => {
      await this.lockedSession(tx, sessionId);
      await tx`INSERT INTO terminal_session_drawings (owner_id,session_id,json) VALUES (${this.ownerId},${sessionId},${json}) ON CONFLICT (owner_id,session_id) DO UPDATE SET json=EXCLUDED.json`;
    });
  }

  private async recovery(tx: SQL, sessionId: string): Promise<SessionRecovery> {
    const session = await this.lockedSession(tx, sessionId);
    if (session.endedAt !== undefined)
      throw new HttpError(409, 'Торговая сессия уже завершена.');
    const drawingState = await this.sessionDrawingState(tx, sessionId);
    if (drawingState?.checkpoint)
      return {
        saved:
          drawingState.drawings === null
            ? drawingState.checkpoint
            : { ...drawingState.checkpoint, drawings: drawingState.drawings },
        source: 'checkpoint',
        tradeCount: session.tradeCount,
      };
    const pending = await tx<
      { id: string }[]
    >`SELECT id FROM terminal_reviews WHERE owner_id=${this.ownerId} AND session_id=${sessionId} LIMIT 1`;
    if (pending.length)
      throw new HttpError(
        409,
        'Сначала заполните характеристики ожидающих сделок.',
      );
    let instrument: Instrument;
    if (session.instruments) {
      await this.lockInstruments(tx, session.instruments);
      instrument = session.instruments[0];
    } else {
      const market = new PostgresMarketStore(tx, this.ownerId);
      try {
        instrument = await market.getInstrument(session.instrumentId, true);
      } catch (cause) {
        if (cause instanceof HttpError && cause.status === 404)
          throw new HttpError(
            409,
            'Инструмент удалён или его CSV был заменён.',
          );
        throw cause;
      }
    }
    const trades = await tx<
      Row<ClosedTrade>[]
    >`SELECT payload - 'photo' - 'characteristics' - 'hesitated' - 'comment' AS payload FROM terminal_trades WHERE owner_id=${this.ownerId} AND session_id=${sessionId} ORDER BY ticket,id`;
    const balances = await tx<
      Row<BalanceHistoryEntry>[]
    >`SELECT payload FROM terminal_balances WHERE owner_id=${this.ownerId} AND session_id=${sessionId} ORDER BY sequence,id`;
    const instrumentIds = (session.instruments ?? [instrument]).map(
      ({ id }) => id,
    );
    const preferences = await tx<{ key: string; value: string }[]>`
      SELECT key, value FROM terminal_preferences, jsonb_each_text(point_values)
      WHERE owner_id=${this.ownerId} AND key IN ${tx(instrumentIds)}`;
    try {
      const saved = buildRecoveredSimulation({
        session,
        instrument,
        trades: trades.map(({ payload }) => payload),
        balanceHistory: balances.map(({ payload }) => payload),
        pointValues: Object.fromEntries(
          preferences.map(({ key, value }) => [key, Number(value)]),
        ),
        savedAt: Date.now(),
      });
      if (
        drawingState?.drawings !== null &&
        drawingState?.drawings !== undefined
      )
        saved.drawings = drawingState.drawings;
      checkpointValue(saved);
      return { saved, source: 'history', tradeCount: trades.length };
    } catch (cause) {
      if (cause instanceof Error) throw new HttpError(409, cause.message);
      throw cause;
    }
  }

  async previewRecovery(sessionId: string): Promise<SessionRecovery> {
    id(sessionId);
    return this.sql.begin((tx) => this.recovery(tx, sessionId));
  }

  async recoverSession(
    sessionId: string,
    expected: { time: number; balance: number; tradeCount: number },
  ): Promise<SessionRecovery> {
    id(sessionId);
    const state = object(expected);
    check(
      finite(state.time) && finite(state.balance) && integer(state.tradeCount),
      'Обновите предварительный просмотр восстановления.',
    );
    return this.sql.begin(async (tx) => {
      const recovery = await this.recovery(tx, sessionId);
      if (recovery.source === 'checkpoint') return recovery;
      if (
        recovery.saved.replay.time !== state.time ||
        recovery.saved.trading.snapshot.balance !== state.balance ||
        recovery.tradeCount !== state.tradeCount
      )
        throw new HttpError(
          409,
          'История сессии изменилась. Откройте восстановление заново.',
        );
      const saved = recovery.saved;
      await tx`INSERT INTO terminal_checkpoints (owner_id,session_id,saved_at,payload) VALUES (${this.ownerId},${sessionId},${saved.savedAt},${saved}::jsonb)`;
      return recovery;
    });
  }

  async list(
    resource: string,
    sessionId: string | undefined,
    cursor: string | null,
  ): Promise<{ items: unknown[]; nextCursor?: string }> {
    check(
      cursor === null || /^\d+$/.test(cursor),
      'Некорректный курсор страницы.',
    );
    const offset = cursor === null ? 0 : Number(cursor);
    check(
      Number.isSafeInteger(offset) && offset >= 0,
      'Некорректный курсор страницы.',
    );
    let rows: Row<unknown>[];
    const limit = PAGE_SIZE;
    switch (resource) {
      case 'sessions':
        rows = await this.sql<
          Row<TradingSession>[]
        >`SELECT payload FROM terminal_sessions WHERE owner_id = ${this.ownerId} ORDER BY started_at DESC, id LIMIT ${limit + 1} OFFSET ${offset}`;
        break;
      case 'reviews':
        rows = await this.sql<
          Row<PendingTradeReview>[]
        >`SELECT payload FROM terminal_reviews WHERE owner_id = ${this.ownerId} ORDER BY session_id, sequence, id LIMIT ${limit + 1} OFFSET ${offset}`;
        break;
      case 'characteristics':
        rows = await this.sql<
          Row<TradeCharacteristic>[]
        >`SELECT payload FROM terminal_characteristics WHERE owner_id = ${this.ownerId} ORDER BY created_at, id LIMIT ${limit + 1} OFFSET ${offset}`;
        break;
      case 'checkpoints':
        rows = await this.sql<
          Row<unknown>[]
        >`SELECT jsonb_strip_nulls(jsonb_build_object(
             'sessionId', session_id,
             'instrument', jsonb_build_object('id', payload->'instrument'->'id', 'ticker', payload->'instrument'->'ticker', 'datasetId', payload->'instrument'->'datasetId'),
             'instruments', (
               SELECT jsonb_agg(jsonb_build_object('id', item->'id', 'ticker', item->'ticker', 'datasetId', item->'datasetId') ORDER BY position)
               FROM jsonb_array_elements(payload->'instruments') WITH ORDINALITY AS items(item, position)
             ),
             'replay', jsonb_build_object('time', payload->'replay'->'time'),
             'savedAt', saved_at
           )) AS payload FROM terminal_checkpoints
           WHERE owner_id = ${this.ownerId} ORDER BY saved_at DESC, session_id LIMIT ${limit + 1} OFFSET ${offset}`;
        break;
      case 'trades':
        rows = await this.sql<
          Row<StoredTrade>[]
        >`SELECT payload FROM terminal_trades WHERE owner_id = ${this.ownerId} AND session_id = ${id(sessionId)} ORDER BY opened_at, ticket, id LIMIT ${limit + 1} OFFSET ${offset}`;
        break;
      case 'balance':
        rows = await this.sql<
          Row<BalanceHistoryEntry>[]
        >`SELECT payload FROM terminal_balances WHERE owner_id = ${this.ownerId} AND session_id = ${id(sessionId)} ORDER BY sequence, id LIMIT ${limit + 1} OFFSET ${offset}`;
        break;
      default:
        throw new HttpError(400, 'Неизвестный раздел истории.');
    }
    const items: unknown[] = [];
    let bytes = 0;
    for (const row of rows.slice(0, limit)) {
      const size = Buffer.byteLength(JSON.stringify(row.payload));
      if (items.length && bytes + size > JSON_BYTES) break;
      items.push(row.payload);
      bytes += size;
    }
    return {
      items,
      ...(rows.length > items.length
        ? { nextCursor: String(offset + items.length) }
        : {}),
    };
  }

  async startSession(value: TradingSession): Promise<void> {
    const session = sessionValue(value);
    session.balance = session.initialBalance;
    await this.sql.begin(async (tx) => {
      if (session.instruments)
        await this.lockInstruments(tx, session.instruments);
      const inserted = await tx<
        { id: string }[]
      >`INSERT INTO terminal_sessions (owner_id, id, started_at, payload) VALUES (${this.ownerId}, ${session.id}, ${session.startedAt}, ${session}::jsonb) ON CONFLICT (owner_id, id) DO NOTHING RETURNING id`;
      if (!inserted.length) return;
      const entry: BalanceHistoryEntry = {
        id: crypto.randomUUID(),
        sessionId: session.id,
        sequence: 0,
        time: session.simulationStartTime as number,
        kind: 'initial',
        change: session.initialBalance as number,
        balance: session.initialBalance as number,
      };
      await tx`INSERT INTO terminal_balances (owner_id,id,session_id,sequence,payload) VALUES (${this.ownerId},${entry.id},${session.id},0,${entry}::jsonb)`;
    });
  }

  async finishSession(sessionId: string, endedAt: number): Promise<void> {
    id(sessionId);
    check(finite(endedAt), 'Некорректное время завершения.');
    await this.sql.begin(async (tx) => {
      const session = await this.lockedSession(tx, sessionId);
      const updated = {
        ...session,
        endedAt: session.endedAt ?? Date.now(),
        simulationEndTime: session.simulationEndTime ?? endedAt / 1000,
      };
      await tx`UPDATE terminal_sessions SET payload = ${updated}::jsonb WHERE owner_id = ${this.ownerId} AND id = ${sessionId}`;
      await this.seedSessionDrawings(tx, [sessionId]);
      await tx`DELETE FROM terminal_checkpoints WHERE owner_id = ${this.ownerId} AND session_id = ${sessionId}`;
    });
  }

  async saveCharacteristic(value: TradeCharacteristic): Promise<void> {
    const item = characteristicValue(value);
    try {
      await this.sql.begin(async (tx) => {
        await tx`SELECT pg_advisory_xact_lock(hashtextextended(${this.ownerId},0))`;
        await tx`INSERT INTO terminal_characteristics (owner_id,id,name,created_at,payload) VALUES (${this.ownerId},${item.id},${item.name},${item.createdAt},${item}::jsonb) ON CONFLICT (owner_id,id) DO UPDATE SET name=EXCLUDED.name, created_at=EXCLUDED.created_at, payload=EXCLUDED.payload`;
      });
    } catch (cause) {
      if (
        cause &&
        typeof cause === 'object' &&
        (('code' in cause && cause.code === '23505') ||
          ('errno' in cause && cause.errno === '23505'))
      )
        throw new HttpError(
          409,
          'Характеристика с таким названием уже существует.',
        );
      throw cause;
    }
  }

  async deleteCharacteristic(characteristicId: string): Promise<void> {
    id(characteristicId);
    await this.sql.begin(async (tx) => {
      await tx`SELECT pg_advisory_xact_lock(hashtextextended(${this.ownerId},0))`;
      await tx`DELETE FROM terminal_characteristics WHERE owner_id=${this.ownerId} AND id=${characteristicId}`;
    });
  }

  async stageClosedTrade(value: PendingTradeReview): Promise<void> {
    const review = reviewValue(value);
    await this.sql.begin(async (tx) => {
      const session = await this.lockedSession(tx, review.trade.sessionId);
      checkTradeInstrument(session, review.trade);
      const exists = await tx<
        { id: string }[]
      >`SELECT id FROM terminal_trades WHERE owner_id=${this.ownerId} AND id=${review.trade.id} UNION ALL SELECT id FROM terminal_reviews WHERE owner_id=${this.ownerId} AND id=${review.trade.id}`;
      if (exists.length) return;
      if (session.endedAt !== undefined)
        throw new HttpError(409, 'Торговая сессия уже завершена.');
      const last = await tx<
        { sequence: number | string }[]
      >`SELECT sequence FROM terminal_balances WHERE owner_id=${this.ownerId} AND session_id=${session.id} ORDER BY sequence DESC LIMIT 1`;
      if (last[0] && Number(last[0].sequence) >= review.balanceEntry.sequence)
        throw new HttpError(
          409,
          'Состояние торговой сессии изменилось. Обновите страницу.',
        );
      const pending = await tx<
        Row<PendingTradeReview>[]
      >`SELECT payload FROM terminal_reviews WHERE owner_id=${this.ownerId} AND session_id=${session.id} ORDER BY sequence`;
      if (
        pending.some(
          (item) =>
            item.payload.balanceEntry.sequence >= review.balanceEntry.sequence,
        )
      )
        throw new HttpError(
          409,
          'Состояние торговой сессии изменилось. Обновите страницу.',
        );
      if (session.balance !== undefined)
        review.balanceEntry.balance =
          pending.reduce(
            (balance, item) => balance + item.payload.trade.profit,
            session.balance,
          ) + review.trade.profit;
      await tx`INSERT INTO terminal_reviews (owner_id,id,session_id,sequence,payload) VALUES (${this.ownerId},${review.trade.id},${session.id},${review.balanceEntry.sequence},${review}::jsonb)`;
    });
  }

  async saveClosedTrade(
    value: ClosedTrade,
    balance: BalanceHistoryEntry,
  ): Promise<void> {
    const submitted = tradeValue(value);
    const submittedBalance = balanceValue(balance);
    check(
      submittedBalance.sessionId === submitted.sessionId &&
        submittedBalance.tradeId === submitted.id,
      'Запись баланса не соответствует закрытой сделке.',
    );
    await this.sql.begin(async (tx) => {
      const session = await this.lockedSession(tx, submitted.sessionId);
      const existing = await tx<
        { id: string }[]
      >`SELECT id FROM terminal_trades WHERE owner_id=${this.ownerId} AND id=${submitted.id}`;
      if (existing.length) return;
      const reviews = await tx<
        Row<PendingTradeReview>[]
      >`SELECT payload FROM terminal_reviews WHERE owner_id=${this.ownerId} AND session_id=${session.id} ORDER BY sequence LIMIT 1`;
      const review = reviews[0]?.payload;
      if (!review || review.trade.id !== submitted.id)
        throw new HttpError(
          409,
          'Сделка удалена или сначала требуется сохранить предыдущую сделку.',
        );
      await tx`SELECT pg_advisory_xact_lock(hashtextextended(${this.ownerId},0))`;
      const definitions = await tx<
        Row<TradeCharacteristic>[]
      >`SELECT payload FROM terminal_characteristics WHERE owner_id=${this.ownerId} ORDER BY created_at`;
      try {
        validateTradeCharacteristicSelections(
          definitions.map((item) => item.payload),
          submitted.characteristics ?? {},
        );
      } catch (cause) {
        throw new HttpError(
          400,
          cause instanceof Error
            ? cause.message
            : 'Проверьте характеристики сделки.',
        );
      }
      let photo: StoredTrade['photo'];
      if (submitted.photo) {
        const photos = await tx<
          { name: string }[]
        >`SELECT name FROM terminal_photos WHERE owner_id=${this.ownerId} AND trade_id=${submitted.id} AND complete=true`;
        if (!photos[0])
          throw new HttpError(409, 'Дождитесь завершения загрузки фото.');
        photo = {
          name: photos[0].name,
          url: `/api/history/photos/${encodeURIComponent(submitted.id)}`,
        };
      }
      const trade: StoredTrade = {
        ...review.trade,
        characteristics: submitted.characteristics ?? {},
        hesitated: submitted.hesitated,
        comment: submitted.comment,
        photo,
      };
      const entry = review.balanceEntry;
      await tx`INSERT INTO terminal_trades (owner_id,id,session_id,opened_at,ticket,payload) VALUES (${this.ownerId},${trade.id},${session.id},${trade.openedAt},${trade.ticket},${trade}::jsonb)`;
      await tx`INSERT INTO terminal_balances (owner_id,id,session_id,sequence,trade_id,payload) VALUES (${this.ownerId},${entry.id},${session.id},${entry.sequence},${trade.id},${entry}::jsonb)`;
      const updated = {
        ...session,
        tradeCount: session.tradeCount + 1,
        totalProfit: session.totalProfit + trade.profit,
        balance: entry.balance,
      };
      await tx`UPDATE terminal_sessions SET payload=${updated}::jsonb WHERE owner_id=${this.ownerId} AND id=${session.id}`;
      await tx`DELETE FROM terminal_reviews WHERE owner_id=${this.ownerId} AND id=${trade.id}`;
      const checkpoints = await tx<
        Row<SavedSimulation>[]
      >`SELECT payload FROM terminal_checkpoints WHERE owner_id=${this.ownerId} AND session_id=${session.id}`;
      const checkpoint = checkpoints[0]?.payload;
      if (
        checkpoint?.trading.snapshot.pendingTradeReviews?.some(
          (item) => item.trade.id === trade.id,
        )
      ) {
        checkpoint.trading.snapshot.pendingTradeReviews =
          checkpoint.trading.snapshot.pendingTradeReviews.filter(
            (item) => item.trade.id !== trade.id,
          );
        checkpoint.savedAt = Math.max(Date.now(), checkpoint.savedAt + 1);
        await tx`UPDATE terminal_checkpoints SET saved_at=${checkpoint.savedAt},payload=${checkpoint}::jsonb WHERE owner_id=${this.ownerId} AND session_id=${session.id}`;
      }
      if (!photo)
        await tx`DELETE FROM terminal_photos WHERE owner_id=${this.ownerId} AND trade_id=${trade.id}`;
    });
  }

  async updateClosedTradeReview(
    sessionId: string,
    tradeId: string,
    selections: Readonly<Record<string, string>>,
    details: ClosedTradeReviewChanges,
  ): Promise<void> {
    id(sessionId);
    id(tradeId);
    const changes = object(selections);
    const notes = object(details);
    check(
      Object.values(changes).every((value) => typeof value === 'string') &&
        Object.keys(notes).every((key) =>
          ['hesitated', 'comment', 'photo'].includes(key),
        ) &&
        (notes.hesitated === undefined ||
          typeof notes.hesitated === 'boolean') &&
        (notes.comment === undefined || typeof notes.comment === 'string'),
      'Некорректные характеристики или заметки сделки.',
    );
    const photo =
      notes.photo === undefined ? { mode: 'keep' } : object(notes.photo);
    check(
      typeof photo.mode === 'string' &&
        ['keep', 'remove', 'replace'].includes(photo.mode),
      'Некорректное изменение фото.',
    );
    const uploadId = photo.mode === 'replace' ? id(photo.uploadId) : undefined;
    await this.sql.begin(async (tx) => {
      await this.lockedSession(tx, sessionId);
      const rows = await tx<
        Row<StoredTrade>[]
      >`SELECT payload FROM terminal_trades WHERE owner_id=${this.ownerId} AND session_id=${sessionId} AND id=${tradeId} FOR UPDATE`;
      const trade = rows[0]?.payload;
      if (!trade)
        throw new HttpError(404, 'Записанная сделка больше не существует.');
      await tx`SELECT pg_advisory_xact_lock(hashtextextended(${this.ownerId},0))`;
      const definitions = await tx<
        Row<TradeCharacteristic>[]
      >`SELECT payload FROM terminal_characteristics WHERE owner_id=${this.ownerId} ORDER BY created_at`;
      const characteristics = definitions.map(({ payload }) => payload);
      try {
        validateTradeCharacteristicEdits(
          characteristics,
          selections,
          trade.characteristics ?? {},
        );
      } catch (cause) {
        throw new HttpError(
          400,
          cause instanceof Error
            ? cause.message
            : 'Проверьте характеристики сделки.',
        );
      }
      const selected = { ...trade.characteristics, ...selections };
      for (const [key, value] of Object.entries(selections))
        if (value === '' && characteristics.some((item) => item.id === key))
          delete selected[key];
      const updated: StoredTrade = { ...trade, characteristics: selected };
      if (notes.hesitated !== undefined)
        updated.hesitated = notes.hesitated as boolean;
      if (notes.comment !== undefined)
        updated.comment = (notes.comment as string) || undefined;
      if (photo.mode === 'remove') {
        await tx`DELETE FROM terminal_photos WHERE owner_id=${this.ownerId} AND trade_id=${tradeId}`;
        updated.photo = undefined;
      } else if (uploadId) {
        const published = await tx<
          { name: string }[]
        >`SELECT name FROM terminal_photos WHERE owner_id=${this.ownerId} AND trade_id=${tradeId} AND upload_id=${uploadId} AND complete=true`;
        let name = published[0]?.name;
        if (!name) {
          const drafts = await tx<
            {
              name: string;
              mime_type: string;
              parts: number;
              count: string | number;
            }[]
          >`SELECT name,mime_type,parts,count(*) AS count FROM terminal_review_photo_parts WHERE owner_id=${this.ownerId} AND trade_id=${tradeId} AND upload_id=${uploadId} GROUP BY name,mime_type,parts LIMIT 2`;
          const draft = drafts[0];
          if (
            drafts.length !== 1 ||
            !draft ||
            Number(draft.count) !== draft.parts
          )
            throw new HttpError(
              409,
              'Дождитесь завершения загрузки фото или загрузите его заново.',
            );
          await tx`DELETE FROM terminal_photos WHERE owner_id=${this.ownerId} AND trade_id=${tradeId}`;
          await tx`INSERT INTO terminal_photos (owner_id,trade_id,session_id,name,mime_type,upload_id,parts,complete) VALUES (${this.ownerId},${tradeId},${sessionId},${draft.name},${draft.mime_type},${uploadId},${draft.parts},true)`;
          await tx`INSERT INTO terminal_photo_parts (owner_id,trade_id,part,bytes) SELECT owner_id,trade_id,part,bytes FROM terminal_review_photo_parts WHERE owner_id=${this.ownerId} AND trade_id=${tradeId} AND upload_id=${uploadId}`;
          name = draft.name;
        }
        updated.photo = {
          name,
          url: `/api/history/photos/${encodeURIComponent(tradeId)}`,
        };
        await tx`DELETE FROM terminal_review_photo_parts WHERE owner_id=${this.ownerId} AND trade_id=${tradeId} AND upload_id=${uploadId}`;
      }
      await tx`UPDATE terminal_trades SET payload=${updated}::jsonb WHERE owner_id=${this.ownerId} AND session_id=${sessionId} AND id=${tradeId}`;
    });
  }

  async saveSimulation(value: SavedSimulation): Promise<void> {
    const saved = checkpointValue(value);
    await this.sql.begin(async (tx) => {
      const session = await this.lockedSession(tx, saved.sessionId);
      if (session.endedAt !== undefined)
        throw new HttpError(
          409,
          'Завершённую сессию нельзя сохранить для продолжения.',
        );
      check(
        matchesSession(session, saved),
        'Сохранение не соответствует торговой сессии.',
      );
      const reviews = await tx<
        { id: string }[]
      >`SELECT id FROM terminal_reviews WHERE owner_id=${this.ownerId} AND session_id=${session.id} LIMIT 1`;
      if (reviews.length)
        throw new HttpError(
          409,
          'Сначала заполните характеристики закрытых сделок.',
        );
      const balances = await tx<
        Row<BalanceHistoryEntry>[]
      >`SELECT payload FROM terminal_balances WHERE owner_id=${this.ownerId} AND session_id=${session.id} ORDER BY sequence DESC LIMIT 1`;
      const last = balances[0]?.payload;
      if (
        (session.balance !== undefined &&
          saved.trading.snapshot.balance !== session.balance) ||
        (last &&
          (last.sequence > saved.trading.balanceSequence ||
            last.time > saved.replay.time))
      )
        throw new HttpError(
          409,
          'Баланс или время сессии изменились. Обновите сохранение.',
        );
      if (saved.drawings === undefined) {
        const state = await this.sessionDrawingState(tx, session.id);
        if (state?.drawings !== null && state?.drawings !== undefined)
          saved.drawings = state.drawings;
      }
      if (saved.drawings !== undefined)
        await tx`INSERT INTO terminal_session_drawings (owner_id,session_id,json) VALUES (${this.ownerId},${session.id},${saved.drawings}) ON CONFLICT (owner_id,session_id) DO UPDATE SET json=EXCLUDED.json`;
      await tx`INSERT INTO terminal_checkpoints (owner_id,session_id,saved_at,payload) VALUES (${this.ownerId},${session.id},${saved.savedAt},${saved}::jsonb) ON CONFLICT (owner_id,session_id) DO UPDATE SET saved_at=EXCLUDED.saved_at, payload=EXCLUDED.payload`;
    });
  }

  async claimSavedSimulation(
    sessionId: string,
    savedAt: number,
  ): Promise<void> {
    id(sessionId);
    check(integer(savedAt), 'Некорректная версия сохранения.');
    await this.sql.begin(async (tx) => {
      const session = await this.lockedSession(tx, sessionId);
      if (session.endedAt !== undefined)
        throw new HttpError(409, 'Торговая сессия уже завершена.');
      await this.seedSessionDrawings(tx, [sessionId]);
      const claimed = await tx<
        { session_id: string }[]
      >`DELETE FROM terminal_checkpoints WHERE owner_id=${this.ownerId} AND session_id=${sessionId} AND saved_at=${savedAt} RETURNING session_id`;
      if (!claimed.length)
        throw new HttpError(
          409,
          'Симуляция уже продолжена или изменена на другом устройстве. Обновите список.',
        );
    });
  }

  async deleteClosedTrade(
    sessionId: string,
    tradeId: string,
  ): Promise<ClosedTrade | undefined> {
    id(sessionId);
    id(tradeId);
    return this.sql.begin(async (tx) => {
      const session = await this.lockedSession(tx, sessionId);
      const found = await tx<
        Row<ClosedTrade>[]
      >`SELECT payload FROM terminal_trades WHERE owner_id=${this.ownerId} AND session_id=${sessionId} AND id=${tradeId}`;
      const removed = found[0]?.payload;
      if (!removed) return;
      const trades = await tx<
        Row<ClosedTrade>[]
      >`SELECT payload FROM terminal_trades WHERE owner_id=${this.ownerId} AND session_id=${sessionId} AND id<>${tradeId}`;
      const entries = await tx<
        Row<BalanceHistoryEntry>[]
      >`SELECT payload FROM terminal_balances WHERE owner_id=${this.ownerId} AND session_id=${sessionId} ORDER BY sequence`;
      const reviews = await tx<
        Row<PendingTradeReview>[]
      >`SELECT payload FROM terminal_reviews WHERE owner_id=${this.ownerId} AND session_id=${sessionId}`;
      const checkpoints = await tx<
        Row<SavedSimulation>[]
      >`SELECT payload FROM terminal_checkpoints WHERE owner_id=${this.ownerId} AND session_id=${sessionId}`;
      const updated = recalculateTradeDeletion(
        session,
        removed,
        trades.map((row) => row.payload),
        entries.map((row) => row.payload),
      );
      await tx`DELETE FROM terminal_trades WHERE owner_id=${this.ownerId} AND id=${tradeId}`;
      await tx`DELETE FROM terminal_balances WHERE owner_id=${this.ownerId} AND trade_id=${tradeId}`;
      await tx`DELETE FROM terminal_reviews WHERE owner_id=${this.ownerId} AND id=${tradeId}`;
      await tx`DELETE FROM terminal_photos WHERE owner_id=${this.ownerId} AND trade_id=${tradeId}`;
      const removedEntry = entries.find(
        (row) => row.payload.tradeId === tradeId,
      )?.payload;
      if (removedEntry)
        await tx`UPDATE terminal_balances SET payload=jsonb_set(payload,'{balance}',to_jsonb((payload->>'balance')::double precision-${removed.profit})) WHERE owner_id=${this.ownerId} AND session_id=${sessionId} AND sequence>${removedEntry.sequence}`;
      await tx`UPDATE terminal_sessions SET payload=${updated.session}::jsonb WHERE owner_id=${this.ownerId} AND id=${sessionId}`;
      if (reviews.length)
        await tx`UPDATE terminal_reviews SET payload=jsonb_set(payload,'{balanceEntry,balance}',to_jsonb((payload->'balanceEntry'->>'balance')::double precision-${removed.profit})) WHERE owner_id=${this.ownerId} AND session_id=${sessionId}`;
      if (checkpoints[0]) {
        const saved = checkpoints[0].payload;
        const checkpoint = {
          ...saved,
          trading: {
            ...saved.trading,
            snapshot: removeClosedTradeFromSnapshot(
              saved.trading.snapshot,
              removed,
            ),
          },
          savedAt: Math.max(Date.now(), saved.savedAt + 1),
        };
        await tx`UPDATE terminal_checkpoints SET saved_at=${checkpoint.savedAt}, payload=${checkpoint}::jsonb WHERE owner_id=${this.ownerId} AND session_id=${sessionId}`;
      }
      return removed;
    });
  }

  async deleteSession(sessionId: string): Promise<void> {
    await this
      .sql`DELETE FROM terminal_sessions WHERE owner_id=${this.ownerId} AND id=${id(sessionId)}`;
  }

  async uploadPhoto(request: Request, tradeId: string): Promise<void> {
    id(tradeId);
    const url = new URL(request.url);
    const part = Number(url.searchParams.get('part'));
    const parts = Number(url.searchParams.get('parts'));
    const name = url.searchParams.get('name');
    const mime = url.searchParams.get('type');
    const uploadId = id(url.searchParams.get('uploadId'));
    check(
      url.searchParams.has('part') &&
        integer(part) &&
        integer(parts) &&
        parts > 0 &&
        parts <= 1000 &&
        part < parts,
      'Некорректная часть фото.',
    );
    check(
      name &&
        name.length <= 1024 &&
        mime &&
        /^image\/[a-z0-9.+-]+$/i.test(mime),
      'Выберите изображение.',
    );
    const bytes = new Uint8Array(await request.arrayBuffer());
    check(
      bytes.byteLength > 0 && bytes.byteLength <= PHOTO_PART_BYTES,
      'Часть фото слишком велика.',
    );
    if (url.searchParams.get('draft') === '1') {
      await this.sql.begin(async (tx) => {
        const trades = await tx<
          { session_id: string }[]
        >`SELECT session_id FROM terminal_trades WHERE owner_id=${this.ownerId} AND id=${tradeId}`;
        const sessionId = trades[0]?.session_id;
        if (!sessionId)
          throw new HttpError(404, 'Записанная сделка больше не существует.');
        await this.lockedSession(tx, sessionId);
        const exists = await tx<
          { id: string }[]
        >`SELECT id FROM terminal_trades WHERE owner_id=${this.ownerId} AND id=${tradeId} AND session_id=${sessionId}`;
        if (!exists.length)
          throw new HttpError(404, 'Записанная сделка больше не существует.');
        const drafts = await tx<
          { name: string; mime_type: string; parts: number }[]
        >`SELECT name,mime_type,parts FROM terminal_review_photo_parts WHERE owner_id=${this.ownerId} AND trade_id=${tradeId} AND upload_id=${uploadId} LIMIT 1`;
        const draft = drafts[0];
        if (
          (!draft && part !== 0) ||
          (draft &&
            (draft.name !== name ||
              draft.mime_type !== mime ||
              draft.parts !== parts))
        )
          throw new HttpError(
            409,
            'Загрузка фото изменилась. Загрузите его заново.',
          );
        if (part === 0)
          await tx`DELETE FROM terminal_review_photo_parts WHERE owner_id=${this.ownerId} AND trade_id=${tradeId} AND upload_id<>${uploadId}`;
        await tx`INSERT INTO terminal_review_photo_parts (owner_id,trade_id,upload_id,part,parts,name,mime_type,bytes) VALUES (${this.ownerId},${tradeId},${uploadId},${part},${parts},${name},${mime},${bytes}) ON CONFLICT (owner_id,trade_id,upload_id,part) DO UPDATE SET bytes=EXCLUDED.bytes`;
      });
      return;
    }
    await this.sql.begin(async (tx) => {
      const target = await tx<
        { session_id: string }[]
      >`SELECT session_id FROM terminal_reviews WHERE owner_id=${this.ownerId} AND id=${tradeId} UNION ALL SELECT session_id FROM terminal_trades WHERE owner_id=${this.ownerId} AND id=${tradeId} LIMIT 1`;
      if (!target[0]) throw new HttpError(404, 'Сделка больше не существует.');
      await this.lockedSession(tx, target[0].session_id);
      await tx`INSERT INTO terminal_photos (owner_id,trade_id,session_id,name,mime_type,upload_id,parts) VALUES (${this.ownerId},${tradeId},${target[0].session_id},${name},${mime},${uploadId},${parts}) ON CONFLICT (owner_id,trade_id) DO NOTHING`;
      const photos = await tx<
        {
          name: string;
          mime_type: string;
          parts: number;
          complete: boolean;
          upload_id: string;
        }[]
      >`SELECT name,mime_type,parts,complete,upload_id FROM terminal_photos WHERE owner_id=${this.ownerId} AND trade_id=${tradeId} FOR UPDATE`;
      let photo = photos[0];
      if (photo && photo.upload_id !== uploadId) {
        const pending = await tx<
          { id: string }[]
        >`SELECT id FROM terminal_reviews WHERE owner_id=${this.ownerId} AND id=${tradeId}`;
        if (!pending.length && photo.complete) return; // A repeated migration preserves a confirmed photo.
        if (part === 0) {
          await tx`DELETE FROM terminal_photo_parts WHERE owner_id=${this.ownerId} AND trade_id=${tradeId}`;
          await tx`UPDATE terminal_photos SET name=${name},mime_type=${mime},upload_id=${uploadId},parts=${parts},complete=false WHERE owner_id=${this.ownerId} AND trade_id=${tradeId}`;
          photo = {
            name,
            mime_type: mime,
            upload_id: uploadId,
            parts,
            complete: false,
          };
        }
      }
      if (
        !photo ||
        photo.upload_id !== uploadId ||
        photo.name !== name ||
        photo.mime_type !== mime ||
        photo.parts !== parts
      )
        throw new HttpError(409, 'Для сделки уже загружается другое фото.');
      if (photo.complete) return;
      await tx`INSERT INTO terminal_photo_parts (owner_id,trade_id,part,bytes) VALUES (${this.ownerId},${tradeId},${part},${bytes}) ON CONFLICT (owner_id,trade_id,part) DO UPDATE SET bytes=EXCLUDED.bytes`;
      await tx`UPDATE terminal_photos SET complete=(SELECT count(*)=${parts} FROM terminal_photo_parts WHERE owner_id=${this.ownerId} AND trade_id=${tradeId}) WHERE owner_id=${this.ownerId} AND trade_id=${tradeId}`;
    });
  }

  async discardReviewPhoto(tradeId: string, uploadId: string): Promise<void> {
    id(tradeId);
    id(uploadId);
    await this.sql.begin(async (tx) => {
      const trades = await tx<
        { session_id: string }[]
      >`SELECT session_id FROM terminal_trades WHERE owner_id=${this.ownerId} AND id=${tradeId}`;
      if (!trades[0]) return;
      await this.lockedSession(tx, trades[0].session_id);
      await tx`DELETE FROM terminal_review_photo_parts WHERE owner_id=${this.ownerId} AND trade_id=${tradeId} AND upload_id=${uploadId}`;
    });
  }

  async getPhoto(tradeId: string, signal: AbortSignal): Promise<Response> {
    id(tradeId);
    const photos = await this.sql<
      { mime_type: string; parts: number; upload_id: string }[]
    >`SELECT mime_type,parts,upload_id FROM terminal_photos WHERE owner_id=${this.ownerId} AND trade_id=${tradeId} AND complete=true`;
    const photo = photos[0];
    if (!photo) throw new HttpError(404, 'Фото не найдено.');
    let part = 0;
    const sql = this.sql;
    const ownerId = this.ownerId;
    return new Response(
      new ReadableStream<Uint8Array>({
        async pull(controller) {
          if (signal.aborted) {
            controller.error(signal.reason);
            return;
          }
          if (part >= photo.parts) {
            controller.close();
            return;
          }
          try {
            const rows = await sql<
              { bytes: Uint8Array }[]
            >`SELECT p.bytes FROM terminal_photo_parts p JOIN terminal_photos photo ON photo.owner_id=p.owner_id AND photo.trade_id=p.trade_id WHERE p.owner_id=${ownerId} AND p.trade_id=${tradeId} AND p.part=${part++} AND photo.upload_id=${photo.upload_id} AND photo.complete=true`;
            if (!rows[0]) throw new Error('Часть фото не найдена.');
            // Bun may transfer a stream chunk; keep the driver's shared receive buffer intact.
            controller.enqueue(Uint8Array.from(rows[0].bytes));
          } catch (cause) {
            controller.error(cause);
          }
        },
      }),
      {
        headers: {
          'Content-Type': photo.mime_type,
          'Cache-Control': 'private, no-store',
          'X-Content-Type-Options': 'nosniff',
          'Content-Security-Policy': "default-src 'none'; sandbox",
        },
      },
    );
  }

  async checkLegacy(value: unknown): Promise<LegacyCheckResult> {
    return {
      conflicts: await this.legacyConflicts(this.sql, legacyBatch(value)),
    };
  }

  private async legacyConflicts(
    sql: SQL,
    batch: LegacyBatch,
  ): Promise<LegacyConflict[]> {
    if (!batch.records.length) return [];
    const keys = batch.records.map((payload, position) => {
      if (batch.table === 'pendingTradeReviews') {
        const row = payload as PendingTradeReview;
        return {
          id: row.trade.id,
          session_id: row.trade.sessionId,
          sequence: row.balanceEntry.sequence,
          payload,
          position,
        };
      }
      if (batch.table === 'suspendedSimulations') {
        const row = payload as SavedSimulation;
        return {
          id: row.sessionId,
          session_id: row.sessionId,
          payload,
          position,
        };
      }
      const row = payload as TradingSession &
        BalanceHistoryEntry &
        TradeCharacteristic;
      return {
        id: row.id,
        session_id: row.sessionId,
        sequence: row.sequence,
        trade_id: row.tradeId,
        name: row.name,
        payload,
        position,
      };
    });
    const tables: Record<LegacyTable, string> = {
      sessions: 'terminal_sessions',
      trades: 'terminal_trades',
      balanceHistory: 'terminal_balances',
      suspendedSimulations: 'terminal_checkpoints',
      tradeCharacteristics: 'terminal_characteristics',
      pendingTradeReviews: 'terminal_reviews',
    };
    let match = sql`existing.id = incoming.id`;
    if (batch.table === 'balanceHistory')
      match = sql`existing.id = incoming.id OR (existing.session_id = incoming.session_id AND existing.sequence = incoming.sequence) OR (incoming.trade_id IS NOT NULL AND existing.trade_id = incoming.trade_id)`;
    else if (batch.table === 'pendingTradeReviews')
      match = sql`existing.id = incoming.id OR (existing.session_id = incoming.session_id AND existing.sequence = incoming.sequence)`;
    else if (batch.table === 'tradeCharacteristics')
      match = sql`existing.id = incoming.id OR lower(existing.name) = lower(incoming.name)`;
    else if (batch.table === 'suspendedSimulations')
      match = sql`existing.session_id = incoming.session_id`;
    // Each unique key matches at most one stored row. JSONB equality ignores object key order.
    const different = await sql<{ id: string }[]>`
      WITH incoming AS (
        SELECT * FROM jsonb_to_recordset(${JSON.stringify(keys)}::text::jsonb)
          AS row(id text, session_id text, sequence bigint, trade_id text, name text, payload jsonb, position integer)
      )
      SELECT incoming.id FROM incoming JOIN ${sql(tables[batch.table])} AS existing
        ON existing.owner_id=${this.ownerId} AND (${match})
        WHERE existing.payload <> incoming.payload
      UNION
      SELECT incoming.id FROM incoming JOIN incoming AS existing
        ON incoming.position > existing.position AND (${match})
        WHERE existing.payload <> incoming.payload`;
    const conflicts: LegacyConflict[] = different.map(({ id }) => ({
      table: batch.table,
      id,
      reason:
        'В облаке или архиве уже есть другая запись с этим идентификатором или уникальным ключом.',
    }));
    if (batch.table === 'pendingTradeReviews') {
      const confirmed = await sql<
        { id: string }[]
      >`SELECT id FROM terminal_trades WHERE owner_id=${this.ownerId} AND id IN ${sql(keys.map((row) => row.id))}`;
      for (const { id } of confirmed)
        conflicts.push({
          table: batch.table,
          id,
          reason: 'Ожидающая сделка уже подтверждена в облаке.',
        });
    }
    if (batch.table === 'suspendedSimulations') {
      const sessions = await sql<
        Row<TradingSession>[]
      >`SELECT payload FROM terminal_sessions WHERE owner_id=${this.ownerId} AND id IN ${sql(keys.map((row) => row.id))}`;
      const byId = new Map(
        sessions.map(({ payload }) => [payload.id, payload]),
      );
      const reviews = batch.records.flatMap(
        (row) => row.trading.snapshot.pendingTradeReviews ?? [],
      );
      const reviewConflicts = new Set<string>();
      for (let offset = 0; offset < reviews.length; offset += PAGE_SIZE) {
        const found = await this.legacyConflicts(sql, {
          table: 'pendingTradeReviews',
          records: reviews.slice(offset, offset + PAGE_SIZE),
        });
        for (const conflict of found) reviewConflicts.add(conflict.id);
      }
      for (const row of batch.records) {
        const session = byId.get(row.sessionId);
        if (session?.endedAt !== undefined)
          conflicts.push({
            table: batch.table,
            id: row.sessionId,
            reason: 'Торговая сессия уже завершена в облаке.',
          });
        if (session && !matchesSession(session, row))
          conflicts.push({
            table: batch.table,
            id: row.sessionId,
            reason: 'Облачная сессия связана с другим инструментом или CSV.',
          });
        if (
          row.trading.snapshot.pendingTradeReviews?.some((review) =>
            reviewConflicts.has(review.trade.id),
          )
        )
          conflicts.push({
            table: batch.table,
            id: row.sessionId,
            reason:
              'Ожидающие сделки сохранения уже изменены или подтверждены в облаке.',
          });
      }
    }
    return conflicts;
  }

  private async assertLegacyUnchanged(
    sql: SQL,
    batch: LegacyBatch,
  ): Promise<void> {
    const conflicts = await this.legacyConflicts(sql, batch);
    if (conflicts.length)
      throw new HttpError(
        409,
        `Перенос остановлен: ${conflicts[0].table}/${conflicts[0].id}. ${conflicts[0].reason}`,
      );
  }

  async importLegacy(value: unknown): Promise<void> {
    const batch = legacyBatch(value);
    if (!batch.records.length) return;
    await this.sql.begin(async (tx) => {
      if (batch.table === 'tradeCharacteristics')
        await tx`SELECT pg_advisory_xact_lock(hashtextextended(${this.ownerId},0))`;
      await this.assertLegacyUnchanged(tx, batch);
      const ownedSessions = async (sessionIds: string[]) => {
        const ids = [...new Set(sessionIds)].sort();
        const rows = await tx<
          Row<TradingSession>[]
        >`SELECT payload FROM terminal_sessions WHERE owner_id=${this.ownerId} AND id IN ${tx(ids)} ORDER BY id FOR UPDATE`;
        check(
          rows.length === ids.length,
          'Сначала перенесите торговые сессии этих записей.',
        );
        return new Map(rows.map((row) => [row.payload.id, row.payload]));
      };
      switch (batch.table) {
        case 'sessions': {
          const rows = batch.records.map((row) => ({
            owner_id: this.ownerId,
            id: row.id,
            started_at: row.startedAt,
            payload: row,
          }));
          await tx`INSERT INTO terminal_sessions ${tx(rows, 'owner_id', 'id', 'started_at', 'payload')} ON CONFLICT (owner_id,id) DO NOTHING`;
          break;
        }
        case 'trades': {
          const values = batch.records;
          const sessions = await ownedSessions(
            values.map((row) => row.sessionId),
          );
          for (const trade of values) {
            const session = sessions.get(trade.sessionId);
            if (session) checkTradeInstrument(session, trade);
          }
          const rows = values.map((row) => ({
            owner_id: this.ownerId,
            id: row.id,
            session_id: row.sessionId,
            opened_at: row.openedAt,
            ticket: row.ticket,
            payload: row,
          }));
          await tx`INSERT INTO terminal_trades ${tx(rows, 'owner_id', 'id', 'session_id', 'opened_at', 'ticket', 'payload')} ON CONFLICT (owner_id,id) DO NOTHING`;
          break;
        }
        case 'balanceHistory': {
          const values = batch.records;
          await ownedSessions(values.map((row) => row.sessionId));
          const rows = values.map((row) => ({
            owner_id: this.ownerId,
            id: row.id,
            session_id: row.sessionId,
            sequence: row.sequence,
            trade_id: row.tradeId ?? null,
            payload: row,
          }));
          await tx`INSERT INTO terminal_balances ${tx(rows, 'owner_id', 'id', 'session_id', 'sequence', 'trade_id', 'payload')} ON CONFLICT DO NOTHING`;
          break;
        }
        case 'tradeCharacteristics': {
          const rows = batch.records.map((row) => ({
            owner_id: this.ownerId,
            id: row.id,
            name: row.name,
            created_at: row.createdAt,
            payload: row,
          }));
          try {
            await tx`INSERT INTO terminal_characteristics ${tx(rows, 'owner_id', 'id', 'name', 'created_at', 'payload')} ON CONFLICT (owner_id,id) DO NOTHING`;
          } catch (cause) {
            if (
              cause &&
              typeof cause === 'object' &&
              (('code' in cause && cause.code === '23505') ||
                ('errno' in cause && cause.errno === '23505'))
            )
              throw new HttpError(
                409,
                'В облаке уже есть другая характеристика с таким названием. Переименуйте её перед переносом истории.',
              );
            throw cause;
          }
          break;
        }
        case 'pendingTradeReviews': {
          const values = batch.records;
          const sessions = await ownedSessions(
            values.map((row) => row.trade.sessionId),
          );
          for (const { trade } of values) {
            const session = sessions.get(trade.sessionId);
            if (session) checkTradeInstrument(session, trade);
          }
          const rows = values.map((row) => ({
            owner_id: this.ownerId,
            id: row.trade.id,
            session_id: row.trade.sessionId,
            sequence: row.balanceEntry.sequence,
            payload: row,
          }));
          if (rows.length)
            await tx`INSERT INTO terminal_reviews ${tx(rows, 'owner_id', 'id', 'session_id', 'sequence', 'payload')} ON CONFLICT DO NOTHING`;
          break;
        }
        case 'suspendedSimulations': {
          const values = batch.records;
          const sessions = await ownedSessions(
            values.map((row) => row.sessionId),
          );
          const pendingIds = [
            ...new Set(
              values.flatMap(
                (row) =>
                  row.trading.snapshot.pendingTradeReviews?.map(
                    (review) => review.trade.id,
                  ) ?? [],
              ),
            ),
          ];
          if (pendingIds.length) {
            const reviews = new Map<string, PendingTradeReview>();
            for (
              let offset = 0;
              offset < pendingIds.length;
              offset += PAGE_SIZE
            ) {
              const pending = await tx<
                Row<PendingTradeReview>[]
              >`SELECT payload FROM terminal_reviews WHERE owner_id=${this.ownerId} AND id IN ${tx(pendingIds.slice(offset, offset + PAGE_SIZE))}`;
              for (const { payload } of pending)
                reviews.set(payload.trade.id, payload);
            }
            for (const row of values) {
              for (const review of row.trading.snapshot.pendingTradeReviews ??
                [])
                check(
                  reviews.get(review.trade.id)?.trade.sessionId ===
                    row.sessionId,
                  'Сначала перенесите ожидающие сделки сохранённой симуляции.',
                );
            }
          }
          const rows = values.map((row) => {
            const session = sessions.get(row.sessionId);
            check(
              session && matchesSession(session, row),
              'Сохранение не соответствует сессии.',
            );
            const expectedBalance =
              row.trading.snapshot.pendingTradeReviews?.reduce(
                (balance, review) => balance + review.trade.profit,
                session.balance ?? 0,
              ) ?? session.balance;
            check(
              session.balance === undefined ||
                row.trading.snapshot.balance === expectedBalance,
              'Баланс сохранения не соответствует перенесённой истории.',
            );
            if (session.endedAt !== undefined)
              throw new HttpError(
                409,
                'Торговая сессия уже завершена в облаке.',
              );
            return {
              owner_id: this.ownerId,
              session_id: row.sessionId,
              saved_at: row.savedAt,
              payload: row,
            };
          });
          if (rows.length)
            await tx`INSERT INTO terminal_checkpoints ${tx(rows, 'owner_id', 'session_id', 'saved_at', 'payload')} ON CONFLICT (owner_id,session_id) DO NOTHING`;
          break;
        }
      }
      if (batch.table === 'sessions')
        await this.seedSessionDrawings(
          tx,
          batch.records.map((row) => row.id),
        );
      else if (batch.table === 'suspendedSimulations')
        await this.seedSessionDrawings(
          tx,
          batch.records.map((row) => row.sessionId),
        );
      // A competing insert can win after preflight. Reject it instead of silently
      // accepting ON CONFLICT DO NOTHING, rolling this whole batch back.
      await this.assertLegacyUnchanged(tx, batch);
    });
  }
}

export async function handleHistory(
  request: Request,
  sql: SQL,
  ownerId: string,
): Promise<Response> {
  const store = new PostgresTradingStore(sql, ownerId);
  const url = new URL(request.url);
  const photoMatch = /^\/api\/history\/photos\/([^/]+)$/.exec(url.pathname);
  if (photoMatch) {
    let tradeId: string;
    try {
      tradeId = decodeURIComponent(photoMatch[1]);
    } catch {
      throw new HttpError(400, 'Некорректный адрес фото.');
    }
    if (request.method === 'GET')
      return store.getPhoto(tradeId, request.signal);
    if (request.method === 'POST') {
      await store.uploadPhoto(request, tradeId);
      return json(null);
    }
    if (request.method === 'DELETE' && url.searchParams.get('draft') === '1') {
      await store.discardReviewPhoto(
        tradeId,
        id(url.searchParams.get('uploadId')),
      );
      return json(null);
    }
    throw new HttpError(405, 'Метод не поддерживается.');
  }
  if (url.pathname !== '/api/history')
    throw new HttpError(404, 'Страница истории не найдена.');
  if (request.method === 'GET') {
    const resource = url.searchParams.get('resource') ?? 'sessions';
    if (resource === 'session')
      return json(
        await store.getSession(
          id(url.searchParams.get('id') ?? url.searchParams.get('sessionId')),
        ),
      );
    if (resource === 'checkpoint')
      return json(
        await store.getSavedSimulation(
          id(url.searchParams.get('id') ?? url.searchParams.get('sessionId')),
        ),
      );
    if (resource === 'drawings')
      return json({
        json: await store.loadSessionDrawings(
          id(url.searchParams.get('id') ?? url.searchParams.get('sessionId')),
        ),
      });
    if (resource === 'recovery')
      return json(
        await store.previewRecovery(
          id(url.searchParams.get('id') ?? url.searchParams.get('sessionId')),
        ),
      );
    return json(
      await store.list(
        resource,
        url.searchParams.get('sessionId') ?? undefined,
        url.searchParams.get('cursor'),
      ),
    );
  }
  if (request.method !== 'POST')
    throw new HttpError(405, 'Метод не поддерживается.');
  const raw = await request.text();
  if (Buffer.byteLength(raw) > JSON_BYTES)
    throw new HttpError(413, 'Передавайте данные истории небольшими порциями.');
  let data: Document;
  try {
    data = object(JSON.parse(raw));
  } catch (cause) {
    if (cause instanceof HttpError) throw cause;
    throw new HttpError(400, 'Ожидается корректный JSON.');
  }
  check(
    typeof data.action === 'string' && Array.isArray(data.args),
    'Укажите действие и аргументы.',
  );
  const args = data.args;
  switch (data.action) {
    case 'startSession':
      await store.startSession(args[0] as TradingSession);
      break;
    case 'finishSession':
      await store.finishSession(id(args[0]), args[1] as number);
      break;
    case 'saveCharacteristic':
      await store.saveCharacteristic(args[0] as TradeCharacteristic);
      break;
    case 'deleteCharacteristic':
      await store.deleteCharacteristic(id(args[0]));
      break;
    case 'stageClosedTrade':
      await store.stageClosedTrade(args[0] as PendingTradeReview);
      break;
    case 'saveClosedTrade':
      await store.saveClosedTrade(
        args[0] as ClosedTrade,
        args[1] as BalanceHistoryEntry,
      );
      break;
    case 'updateClosedTradeReview':
      await store.updateClosedTradeReview(
        id(args[0]),
        id(args[1]),
        args[2] as Record<string, string>,
        args[3] as ClosedTradeReviewChanges,
      );
      break;
    case 'saveSimulation':
      await store.saveSimulation(args[0] as SavedSimulation);
      break;
    case 'saveSessionDrawings':
      await store.saveSessionDrawings(id(args[0]), args[1] as string);
      break;
    case 'recoverSession':
      return json(
        await store.recoverSession(
          id(args[0]),
          args[1] as Parameters<PostgresTradingStore['recoverSession']>[1],
        ),
      );
    case 'claimSavedSimulation':
      await store.claimSavedSimulation(id(args[0]), args[1] as number);
      break;
    case 'deleteClosedTrade':
      return json(await store.deleteClosedTrade(id(args[0]), id(args[1])));
    case 'deleteSession':
      await store.deleteSession(id(args[0]));
      break;
    case 'importLegacy':
      await store.importLegacy(args[0]);
      break;
    case 'checkLegacy':
      return json(await store.checkLegacy(args[0]));
    default:
      throw new HttpError(400, 'Неизвестное действие истории.');
  }
  return json(null);
}
