import type { Candle, Instrument } from '../domain/market';
import { removeClosedTradeFromSnapshot } from '../domain/trade-deletion';
import {
  type BalanceHistoryEntry,
  type ClosedTrade,
  calculateProfit,
  limitReferencePrice,
  type PendingTradeReview,
  type ProtectionLevels,
  type TradeCloseReason,
  type TradeOrder,
  type TradeProtection,
  type TradeReviewDetails,
  type TradeSide,
  type TradingCheckpoint,
  type TradingSession,
  type TradingSnapshot,
  validateInitialBalance,
  validatePrice,
  validateProtection,
  validateVolume,
} from '../domain/trading';
import type { SimulationEngine } from './simulation-engine';

interface TradingHistoryWriter {
  deleteClosedTrade(
    sessionId: string,
    tradeId: string,
  ): Promise<ClosedTrade | undefined>;
  stageClosedTrade(review: PendingTradeReview): Promise<void>;
  saveClosedTrade(
    trade: ClosedTrade,
    entry: BalanceHistoryEntry,
  ): Promise<void>;
  finishSession(sessionId: string, endedAt: number): Promise<void>;
}

interface TradingInstrument extends Instrument {
  pointValuePer001: number;
}

export class TradingEngine {
  private snapshot: TradingSnapshot;
  private readonly instruments = new Map<string, TradingInstrument>();
  private ticket = 1;
  private balanceSequence = 0;
  private readonly listeners = new Set<() => void>();
  private unsubscribeCandles?: () => void;
  private unsubscribeSecond?: () => void;
  private unsubscribeSimulation?: () => void;
  private simulation?: SimulationEngine;
  private releaseReviewHold?: () => void;
  private savingReview = false;
  private deletingTrade = false;
  private readonly pendingWrites: (() => Promise<void>)[] = [];
  private writeChain = Promise.resolve();
  private closed = false;

  constructor(
    private readonly session: TradingSession,
    instrument: Instrument,
    private readonly history: TradingHistoryWriter,
  ) {
    const selection = session.instruments ?? [instrument];
    for (const item of selection) {
      if (!Number.isFinite(item.pointSize) || item.pointSize <= 0)
        throw new Error(
          `Не удалось загрузить сохранённый размер пункта для ${item.ticker}. Перезапустите локальный сервис и сохраните настройку инструмента ещё раз.`,
        );
      this.instruments.set(item.id, { ...item, pointValuePer001: 1 });
    }
    if (
      this.instruments.size !== selection.length ||
      this.instruments.get(session.instrumentId)?.datasetId !==
        session.datasetId
    )
      throw new Error('Некорректный набор инструментов торговой сессии.');
    const initialBalance = session.initialBalance ?? Number.NaN;
    validateInitialBalance(initialBalance);
    this.snapshot = {
      sessionId: session.id,
      currentTime: session.simulationStartTime ?? session.startedAt / 1000,
      ...(session.instruments && {
        activeInstrumentId: session.instrumentId,
        currentPrices: {},
      }),
      balance: initialBalance,
      orders: [],
      markers: [],
      pendingTradeReviews: [],
      finished: false,
    };
  }

  static restore(
    session: TradingSession,
    instrument: Instrument,
    history: TradingHistoryWriter,
    checkpoint: TradingCheckpoint,
  ): TradingEngine {
    const { snapshot, pointValuePer001, nextTicket, balanceSequence } =
      checkpoint;
    if (
      session.id !== snapshot.sessionId ||
      session.instrumentId !== instrument.id ||
      session.datasetId !== instrument.datasetId ||
      snapshot.finished ||
      !Number.isFinite(snapshot.currentTime) ||
      !Number.isFinite(snapshot.balance) ||
      !Number.isFinite(pointValuePer001) ||
      pointValuePer001 <= 0 ||
      !Number.isSafeInteger(nextTicket) ||
      nextTicket < 1 ||
      !Number.isSafeInteger(balanceSequence) ||
      balanceSequence < 0 ||
      snapshot.orders.some((order) => order.ticket >= nextTicket)
    )
      throw new Error('Некорректное сохранённое состояние торговой сессии.');
    const trading = new TradingEngine(session, instrument, history);
    trading.snapshot = structuredClone(snapshot);
    trading.instrument.pointValuePer001 = pointValuePer001;
    for (const [id, value] of Object.entries(checkpoint.pointValues ?? {})) {
      validatePrice(value, 'Цена пункта');
      trading.requireInstrument(id).pointValuePer001 = value;
    }
    for (const order of snapshot.orders) {
      const { id, firstTime, lastTime } = trading.requireInstrument(
        order.instrumentId,
      );
      // Older checkpoints kept the last price only on the order between ticks.
      if (
        session.instruments &&
        !snapshot.lastPrices &&
        trading.quote(id) === undefined &&
        snapshot.currentTime >= firstTime &&
        snapshot.currentTime <= Math.ceil(lastTime)
      ) {
        trading.snapshot.lastPrices ??= Object.create(null) as Record<
          string,
          number
        >;
        trading.snapshot.lastPrices[id] = order.currentPrice;
      }
    }
    if (session.instruments)
      trading.snapshot.currentPrice = trading.quote(trading.instrument.id);
    trading.ticket = nextTicket;
    trading.balanceSequence = balanceSequence;
    return trading;
  }

  async checkpoint(): Promise<TradingCheckpoint> {
    this.assertActive();
    await this.flushWrites();
    if (this.snapshot.error) throw new Error(this.snapshot.error);
    this.assertActive();
    return {
      snapshot: structuredClone(this.snapshot),
      pointValuePer001: this.instrument.pointValuePer001,
      ...(this.session.instruments && {
        pointValues: Object.fromEntries(
          Array.from(this.instruments, ([id, item]) => [
            id,
            item.pointValuePer001,
          ]),
        ),
      }),
      nextTicket: this.ticket,
      balanceSequence: this.balanceSequence,
    };
  }

  detach(): void {
    this.unsubscribeSecond?.();
    this.unsubscribeCandles?.();
    this.unsubscribeSimulation?.();
    this.unsubscribeSecond = undefined;
    this.unsubscribeCandles = undefined;
    this.unsubscribeSimulation = undefined;
    this.releaseReviewHold?.();
    this.releaseReviewHold = undefined;
    this.simulation = undefined;
  }

  getSnapshot = (): TradingSnapshot => this.snapshot;

  subscribe = (listener: () => void): (() => void) => {
    this.listeners.add(listener);
    return () => this.listeners.delete(listener);
  };

  connect(simulation: SimulationEngine): void {
    this.detach();
    this.simulation = simulation;
    this.unsubscribeSecond = simulation.onSecond(this.processSecond);
    this.unsubscribeCandles = simulation.onCandles(() => this.publish());
    this.unsubscribeSimulation = simulation.subscribe(() => {
      const status = simulation.getSnapshot().status;
      if (status === 'finished' || status === 'error')
        void this.finish(simulation.getSnapshot().time);
    });
    if (this.snapshot.pendingTradeReviews?.length) this.pauseForReview();
  }

  selectInstrument(instrumentId: string): void {
    if (instrumentId === this.instrument.id) return;
    this.requireInstrument(instrumentId);
    this.snapshot = {
      ...this.snapshot,
      activeInstrumentId: instrumentId,
      currentPrice: this.quote(instrumentId),
    };
    this.publish();
  }

  setPointValuePer001(
    value: number,
    instrumentId = this.instrument.id,
    pointSize?: number,
  ): void {
    if (!Number.isFinite(value) || value <= 0)
      throw new Error('Цена пункта должна быть числом больше нуля.');
    const instrument = this.requireInstrument(instrumentId);
    if (pointSize !== undefined) {
      if (!Number.isFinite(pointSize) || pointSize <= 0)
        throw new Error('Размер пункта должен быть числом больше нуля.');
      instrument.pointSize = pointSize;
    }
    instrument.pointValuePer001 = value;
    this.snapshot.orders = this.snapshot.orders.map((order) =>
      order.instrumentId === instrumentId && order.status === 'open'
        ? { ...order, profit: this.profit(order, order.currentPrice) }
        : order,
    );
    this.publish();
  }

  openMarket(side: TradeSide, volume: number): void {
    this.assertActive();
    validateVolume(volume);
    const price = this.snapshot.currentPrice;
    if (price === undefined)
      throw new Error('Дождитесь первого изменения цены симуляции.');
    const time = this.snapshot.currentTime;
    const id = crypto.randomUUID();
    this.snapshot.orders = [
      ...this.snapshot.orders,
      {
        id,
        ticket: this.ticket++,
        instrumentId: this.instrument.id,
        ticker: this.instrument.ticker,
        side,
        kind: 'market',
        status: 'open',
        volume,
        price,
        currentPrice: price,
        profit: 0,
        placedAt: time,
        openedAt: time,
      },
    ];
    this.snapshot.markers = [
      ...this.snapshot.markers,
      {
        id: crypto.randomUUID(),
        orderId: id,
        instrumentId: this.instrument.id,
        phase: 'open',
        time,
        price,
        side,
      },
    ];
    this.publish();
  }

  placeLimit(side: TradeSide, price: number, volume: number): void {
    this.assertActive();
    validatePrice(price, 'Цена лимитного ордера');
    validateVolume(volume);
    const currentPrice = limitReferencePrice(this.snapshot);
    if (currentPrice === undefined)
      throw new Error('Дождитесь первого изменения цены симуляции.');
    if (
      (side === 'buy' && price >= currentPrice) ||
      (side === 'sell' && price <= currentPrice)
    )
      throw new Error(
        'Лимитный ордер должен находиться по правильную сторону цены.',
      );
    this.snapshot.orders = [
      ...this.snapshot.orders,
      {
        id: crypto.randomUUID(),
        ticket: this.ticket++,
        instrumentId: this.instrument.id,
        ticker: this.instrument.ticker,
        side,
        kind: 'limit',
        status: 'pending',
        volume,
        price,
        currentPrice,
        profit: 0,
        placedAt: this.snapshot.currentTime,
      },
    ];
    this.publish();
  }

  editOrder(
    id: string,
    changes: { price?: number; volume?: number } & ProtectionLevels,
  ): void {
    this.assertActive();
    const order = this.requireOrder(id);
    const volume = changes.volume ?? order.volume;
    validateVolume(volume);
    if (order.status === 'open' && volume !== order.volume)
      throw new Error('Нельзя изменить объём уже открытой сделки.');
    const price = changes.price ?? order.price;
    validatePrice(price, 'Цена ордера');
    const shift = order.status === 'pending' ? price - order.price : 0;
    const referencePrice = order.status === 'open' ? order.currentPrice : price;
    const protection = {
      stopLoss:
        'stopLoss' in changes
          ? changes.stopLoss
          : order.stopLoss === undefined
            ? undefined
            : order.stopLoss + shift,
      takeProfit:
        'takeProfit' in changes
          ? changes.takeProfit
          : order.takeProfit === undefined
            ? undefined
            : order.takeProfit + shift,
    };
    validateProtection(order.side, referencePrice, protection);
    const edited = { ...order, price, volume, ...protection };
    const quote = this.quote(order.instrumentId);
    const updated =
      edited.status === 'pending' && quote !== undefined
        ? this.fillLimit(edited, quote)
        : edited;
    this.snapshot.orders = this.snapshot.orders.map((item) =>
      item.id === id ? updated : item,
    );
    this.publish();
  }

  setProtection(
    id: string,
    field: TradeProtection,
    value: number | undefined,
  ): void {
    const order = this.requireOrder(id);
    this.editOrder(id, {
      stopLoss: field === 'stopLoss' ? value : order.stopLoss,
      takeProfit: field === 'takeProfit' ? value : order.takeProfit,
    });
  }

  closeOrder(id: string): void {
    this.assertActive();
    const order = this.requireOrder(id);
    if (order.status === 'pending') {
      this.snapshot.orders = this.snapshot.orders.filter(
        (item) => item.id !== id,
      );
      this.publish();
      return;
    }
    this.simulation?.pause();
    // Settling the clock may have repriced or already closed this position.
    const position = this.snapshot.orders.find((item) => item.id === id);
    if (!position) return;
    this.snapshot.orders = this.snapshot.orders.filter(
      (item) => item.id !== id,
    );
    this.recordClose(
      position,
      position.currentPrice,
      this.snapshot.currentTime,
      'manual',
    );
    this.publish();
  }

  async saveTradeReview(
    id: string,
    characteristics: Record<string, string>,
    details: TradeReviewDetails = {},
  ): Promise<void> {
    if (this.deletingTrade) throw new Error('Дождитесь удаления сделки.');
    if (this.savingReview) throw new Error('Сделка уже сохраняется.');
    const review = this.snapshot.pendingTradeReviews?.[0];
    if (!review || review.trade.id !== id)
      throw new Error('Сначала сохраните характеристики предыдущей сделки.');
    this.savingReview = true;
    try {
      await this.flushWrites();
      if (this.snapshot.error) throw new Error(this.snapshot.error);
      await this.history.saveClosedTrade(
        {
          ...review.trade,
          characteristics: { ...characteristics },
          hesitated: details.hesitated,
          comment: details.comment,
          photo: details.photo && { ...details.photo },
        },
        review.balanceEntry,
      );
      this.snapshot.pendingTradeReviews =
        this.snapshot.pendingTradeReviews?.filter(
          (item) => item.trade.id !== id,
        );
      if (!this.snapshot.pendingTradeReviews?.length) {
        // Play may have been pressed while the review window was minimized.
        this.simulation?.pause();
        this.releaseReviewHold?.();
        this.releaseReviewHold = undefined;
      }
      this.publish();
    } finally {
      this.savingReview = false;
    }
  }

  async deleteClosedTrade(id: string): Promise<void> {
    if (this.deletingTrade || this.savingReview)
      throw new Error('Дождитесь завершения текущего сохранения истории.');
    this.deletingTrade = true;
    this.simulation?.pause();
    const release = this.simulation?.hold();
    try {
      await this.flushWrites();
      if (this.snapshot.error) throw new Error(this.snapshot.error);
      const trade = await this.history.deleteClosedTrade(this.session.id, id);
      if (trade) {
        this.snapshot = removeClosedTradeFromSnapshot(this.snapshot, trade);
        this.publish();
      }
    } finally {
      this.deletingTrade = false;
      release?.();
    }
  }

  async finish(time = this.snapshot.currentTime): Promise<void> {
    if (this.closed) return this.flushWrites();
    this.closed = true;
    this.detach();
    for (const order of this.snapshot.orders) {
      if (order.status === 'open')
        this.recordClose(order, order.currentPrice, time, 'simulation-end');
    }
    this.snapshot.orders = [];
    this.snapshot.currentTime = time;
    this.snapshot.finished = true;
    this.publish();
    this.enqueueWrite(() =>
      this.history.finishSession(this.session.id, time * 1000),
    );
    await this.writeChain;
  }

  private readonly processSecond = (
    time: number,
    quotes: ReadonlyMap<string, Candle>,
  ): void => {
    this.snapshot.currentTime = time;
    this.snapshot.currentPrice = quotes.get(this.instrument.datasetId)?.close;
    if (this.session.instruments) {
      const prices: Record<string, number> = Object.create(null);
      let lastPrices: Record<string, number> | undefined;
      for (const { id, datasetId, lastTime } of this.instruments.values()) {
        const candle = quotes.get(datasetId);
        if (candle) prices[id] = candle.close;
        else if (time <= Math.ceil(lastTime)) {
          const last = this.quote(id) ?? this.snapshot.lastPrices?.[id];
          if (typeof last === 'number') {
            lastPrices ??= Object.create(null) as Record<string, number>;
            lastPrices[id] = last;
          }
        }
      }
      this.snapshot.currentPrices = prices;
      this.snapshot.lastPrices = lastPrices;
    }
    if (!this.snapshot.orders.length) return;

    // Settle the entire second in ticket order, even if the first exit pauses replay.
    const remaining: TradeOrder[] = [];
    for (const order of this.snapshot.orders) {
      const candle = quotes.get(
        this.requireInstrument(order.instrumentId).datasetId,
      );
      if (!candle) {
        remaining.push(order);
        continue;
      }
      const { low, high, close } = candle;
      if (order.status === 'pending') {
        remaining.push(this.fillLimit(order, close, low, high));
        continue;
      }
      const stopHit =
        order.stopLoss !== undefined &&
        (order.side === 'buy' ? low <= order.stopLoss : high >= order.stopLoss);
      const targetHit =
        order.takeProfit !== undefined &&
        (order.side === 'buy'
          ? high >= order.takeProfit
          : low <= order.takeProfit);
      if (stopHit || targetHit) {
        const reason: TradeCloseReason = stopHit ? 'stop-loss' : 'take-profit';
        const exitPrice = stopHit ? order.stopLoss : order.takeProfit;
        this.recordClose(order, exitPrice ?? close, time, reason);
      } else {
        remaining.push({
          ...order,
          currentPrice: close,
          profit: this.profit(order, close),
        });
      }
    }
    this.snapshot.orders = remaining;
  };

  private fillLimit(
    order: TradeOrder,
    price: number,
    low = price,
    high = price,
  ): TradeOrder {
    const reached =
      order.side === 'buy' ? low <= order.price : high >= order.price;
    if (!reached) return { ...order, currentPrice: price };
    const time = this.snapshot.currentTime;
    this.snapshot.markers = [
      ...this.snapshot.markers,
      {
        id: crypto.randomUUID(),
        orderId: order.id,
        instrumentId: order.instrumentId,
        phase: 'open',
        time,
        price: order.price,
        side: order.side,
      },
    ];
    return {
      ...order,
      status: 'open',
      currentPrice: price,
      openedAt: time,
      profit: this.profit(order, price),
    };
  }

  private recordClose(
    order: TradeOrder,
    exitPrice: number,
    closedAt: number,
    closeReason: TradeCloseReason,
  ): void {
    const openedAt = order.openedAt ?? order.placedAt;
    const profit = this.profit(order, exitPrice);
    const closedTrade: ClosedTrade = {
      id: crypto.randomUUID(),
      orderId: order.id,
      sessionId: this.session.id,
      ticket: order.ticket,
      instrumentId: order.instrumentId,
      ticker: order.ticker,
      side: order.side,
      kind: order.kind,
      volume: order.volume,
      entryPrice: order.price,
      exitPrice,
      openedAt,
      closedAt,
      profit,
      closeReason,
    };
    this.snapshot.markers = [
      ...this.snapshot.markers,
      {
        id: crypto.randomUUID(),
        orderId: order.id,
        instrumentId: order.instrumentId,
        phase: 'close',
        time: closedAt,
        price: exitPrice,
        side: order.side,
      },
    ];
    this.snapshot.balance += profit;
    const balanceEntry: BalanceHistoryEntry = {
      id: crypto.randomUUID(),
      sessionId: this.session.id,
      sequence: ++this.balanceSequence,
      time: closedAt,
      kind: 'trade',
      change: profit,
      balance: this.snapshot.balance,
      tradeId: closedTrade.id,
    };
    const review = { trade: closedTrade, balanceEntry };
    this.snapshot.pendingTradeReviews = [
      ...(this.snapshot.pendingTradeReviews ?? []),
      review,
    ];
    this.pauseForReview();
    this.enqueueWrite(() => this.history.stageClosedTrade(review));
  }

  private pauseForReview(): void {
    this.simulation?.pause();
    if (!this.releaseReviewHold)
      this.releaseReviewHold = this.simulation?.hold();
  }

  private get instrument(): TradingInstrument {
    return this.requireInstrument(
      this.snapshot.activeInstrumentId ?? this.session.instrumentId,
    );
  }

  private requireInstrument(instrumentId: string): TradingInstrument {
    const instrument = this.instruments.get(instrumentId);
    if (!instrument) throw new Error('Инструмент не входит в торговую сессию.');
    return instrument;
  }

  private quote(instrumentId: string): number | undefined {
    if (!this.session.instruments) return this.snapshot.currentPrice;
    const prices = this.snapshot.currentPrices;
    return prices && Object.hasOwn(prices, instrumentId)
      ? prices[instrumentId]
      : undefined;
  }

  private profit(order: TradeOrder, price: number): number {
    const instrument = this.requireInstrument(order.instrumentId);
    return calculateProfit(
      order.side,
      order.price,
      price,
      instrument.pointSize,
      instrument.pointValuePer001,
      order.volume,
    );
  }

  private requireOrder(id: string): TradeOrder {
    const order = this.snapshot.orders.find((item) => item.id === id);
    if (!order) throw new Error('Ордер уже закрыт или удалён.');
    return order;
  }

  private assertActive(): void {
    if (this.deletingTrade) throw new Error('Дождитесь удаления сделки.');
    if (this.closed || this.snapshot.finished)
      throw new Error('Торговая сессия уже завершена.');
    if (this.snapshot.pendingTradeReviews?.length)
      throw new Error('Сначала заполните характеристики закрытой сделки.');
  }

  private enqueueWrite(write: () => Promise<void>): void {
    this.pendingWrites.push(write);
    void this.flushWrites();
  }

  private flushWrites(): Promise<void> {
    this.writeChain = this.writeChain
      .then(async () => {
        while (this.pendingWrites.length) {
          await this.pendingWrites[0]();
          this.pendingWrites.shift();
        }
        if (this.snapshot.error) {
          this.snapshot.error = undefined;
          this.publish();
        }
      })
      .catch((cause: unknown) => {
        this.snapshot.error =
          cause instanceof Error
            ? `Не удалось сохранить историю: ${cause.message}`
            : 'Не удалось сохранить историю торговой сессии.';
        this.publish();
      });
    return this.writeChain;
  }

  private publish(): void {
    this.snapshot = { ...this.snapshot };
    for (const listener of this.listeners) listener();
  }
}
