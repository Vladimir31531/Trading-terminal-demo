import type { Candle, Instrument } from '../domain/market';
import {
  type SimulationCheckpoint,
  type SimulationSettings,
  type SimulationSnapshot,
  validateSimulationInstruments,
  validateSimulationSettings,
  validateSimulationSpeed,
} from '../domain/simulation';
import type { MarketRepository } from './market-repository';
import { loadSharedPage, type ReplaySecond } from './replay-page';

const DEFAULT_PAGE_SIZE = 800;
const MAX_FRAME_CANDLES = 800;
const PREFETCH_REMAINING = 200;
type ReplaySource = Pick<MarketRepository, 'loadSeconds' | 'replayPageSize'>;

export interface SimulationScheduler {
  now(): number;
  request(callback: (timestamp: number) => void): number;
  cancel(id: number): void;
}

const browserScheduler: SimulationScheduler = {
  now: () => performance.now(),
  request: (callback) => requestAnimationFrame(callback),
  cancel: (id) => cancelAnimationFrame(id),
};

type SecondListener = (
  time: number,
  quotes: ReadonlyMap<string, Candle>,
) => void;

/** A single feed retains its source cadence. Shared sessions use one UTC clock. */
export class SimulationEngine {
  readonly id = crypto.randomUUID();
  readonly datasetId: string;
  readonly instruments?: readonly Instrument[];
  readonly settings: Readonly<SimulationSettings>;
  private snapshot: SimulationSnapshot;
  private readonly listeners = new Set<() => void>();
  private readonly tickListeners = new Set<(candle: Candle) => void>();
  private readonly secondListeners = new Set<SecondListener>();
  private readonly candleListeners = new Map<
    (candles: Candle[]) => void,
    string
  >();
  private readonly controller = new AbortController();
  private page: ReplaySecond[] = [];
  private nextPage: ReplaySecond[] | undefined;
  private index = 0;
  private after: number | undefined;
  private hasMore = true;
  private fetching = false;
  private started = false;
  private preparation?: Promise<void>;
  private delivered = false;
  private disposed = false;
  private wantsPlay = true;
  private holds = 0;
  private hidden = typeof document !== 'undefined' && document.hidden;
  private frame: number | undefined;
  private lastFrame: number | undefined;
  private budget = 0;
  private settling = false;
  private readonly pageSize: number;
  private readonly prefetchRemaining: number;

  constructor(
    feed: string | readonly Instrument[],
    settings: SimulationSettings,
    private readonly source: ReplaySource,
    private readonly scheduler: SimulationScheduler = browserScheduler,
  ) {
    if (typeof feed === 'string') {
      validateSimulationSettings(settings);
      this.datasetId = feed;
    } else {
      validateSimulationInstruments(settings, feed);
      this.instruments = [...feed];
      this.datasetId = feed[0].datasetId;
    }
    this.settings = Object.freeze({ ...settings });
    this.pageSize = source.replayPageSize ?? DEFAULT_PAGE_SIZE;
    if (
      !Number.isInteger(this.pageSize) ||
      this.pageSize < 1 ||
      this.pageSize > 5000
    )
      throw new Error('Размер порции симуляции должен быть от 1 до 5000.');
    this.prefetchRemaining =
      this.pageSize > DEFAULT_PAGE_SIZE
        ? Math.floor(this.pageSize / 2)
        : PREFETCH_REMAINING;
    this.snapshot = {
      status: 'loading',
      time: settings.startTime,
      speed: settings.speed,
    };
    if (typeof document !== 'undefined')
      document.addEventListener('visibilitychange', this.visibilityChanged);
  }

  static restore(
    feed: string | readonly Instrument[],
    settings: SimulationSettings,
    source: ReplaySource,
    checkpoint: SimulationCheckpoint,
    scheduler: SimulationScheduler = browserScheduler,
  ): SimulationEngine {
    validateSimulationSpeed(checkpoint.speed);
    if (
      !Number.isFinite(checkpoint.time) ||
      checkpoint.time < settings.startTime ||
      checkpoint.time > settings.endTime ||
      typeof checkpoint.delivered !== 'boolean' ||
      (!checkpoint.delivered && checkpoint.time !== settings.startTime) ||
      !Number.isFinite(checkpoint.budget) ||
      checkpoint.budget < 0
    )
      throw new Error('Некорректное сохранённое состояние симуляции.');
    const simulation = new SimulationEngine(feed, settings, source, scheduler);
    simulation.wantsPlay = false;
    simulation.delivered = checkpoint.delivered;
    simulation.budget = checkpoint.budget;
    simulation.after = checkpoint.delivered ? checkpoint.time : undefined;
    simulation.snapshot = {
      status: 'paused',
      time: checkpoint.time,
      speed: checkpoint.speed,
    };
    return simulation;
  }

  exportCheckpoint(): SimulationCheckpoint {
    if (this.ended())
      throw new Error(
        'Завершённую симуляцию нельзя сохранить для продолжения.',
      );
    return {
      time: this.snapshot.time,
      speed: this.snapshot.speed,
      delivered: this.delivered,
      budget: this.budget,
    };
  }

  getSnapshot = (): SimulationSnapshot => this.snapshot;

  subscribe = (listener: () => void): (() => void) => {
    this.listeners.add(listener);
    return () => this.listeners.delete(listener);
  };

  onCandles(
    listener: (candles: Candle[]) => void,
    datasetId = this.datasetId,
  ): () => void {
    this.candleListeners.set(listener, datasetId);
    return () => this.candleListeners.delete(listener);
  }

  onSecond(listener: SecondListener): () => void {
    this.secondListeners.add(listener);
    return () => this.secondListeners.delete(listener);
  }

  /** Observe execution one source second at a time, before chart batch delivery. */
  onCandle(listener: (candle: Candle) => void): () => void {
    this.tickListeners.add(listener);
    return () => this.tickListeners.delete(listener);
  }

  start(): Promise<void> {
    if (this.started) return this.preparation ?? Promise.resolve();
    if (this.disposed) return Promise.resolve();
    // Only a new shared replay can skip the empty prefix. The exclusive cursor
    // keeps subsecond quotes and leaves saved checkpoints and later gaps intact.
    const { firstQuoteTime, startTime } = this.settings;
    if (
      this.instruments &&
      this.after === undefined &&
      firstQuoteTime !== undefined &&
      firstQuoteTime > startTime
    ) {
      this.after = firstQuoteTime - 1;
    }
    this.started = true;
    this.preparation = this.fetchPage();
    return this.preparation;
  }

  play(): void {
    if (this.ended()) return;
    this.wantsPlay = true;
    if (!this.started) this.start();
    this.resume();
  }

  pause(): void {
    if (this.ended()) return;
    this.settle(this.scheduler.now());
    this.wantsPlay = false;
    this.cancelFrame();
    this.updateStatus();
  }

  setSpeed(speed: number): void {
    validateSimulationSpeed(speed);
    if (this.disposed || speed === this.snapshot.speed) return;
    this.settle(this.scheduler.now());
    this.publish({ speed });
  }

  /** Freeze replay during chart reloads without changing the user's Play/Pause intent. */
  hold(): () => void {
    if (!this.holds) this.settle(this.scheduler.now());
    this.holds++;
    this.cancelFrame();
    let released = false;
    return () => {
      if (released) return;
      released = true;
      this.holds--;
      if (!this.holds) this.resume();
    };
  }

  destroy(): void {
    if (this.disposed) return;
    this.disposed = true;
    this.controller.abort();
    this.cancelFrame();
    if (typeof document !== 'undefined')
      document.removeEventListener('visibilitychange', this.visibilityChanged);
    this.listeners.clear();
    this.tickListeners.clear();
    this.secondListeners.clear();
    this.candleListeners.clear();
    this.page = [];
    this.nextPage = undefined;
  }

  private readonly visibilityChanged = () => {
    this.hidden = document.hidden;
    // Background time is not a backlog of prices to reveal on tab return.
    this.cancelFrame();
    if (!this.hidden) this.resume();
  };

  private ended(): boolean {
    return (
      this.disposed ||
      this.snapshot.status === 'finished' ||
      this.snapshot.status === 'error'
    );
  }

  private remaining(): number {
    return this.page.length - this.index;
  }

  private clockRunning(): boolean {
    return (
      !this.ended() &&
      this.started &&
      this.wantsPlay &&
      !this.holds &&
      !this.hidden &&
      this.delivered &&
      this.remaining() > 0
    );
  }

  private publish(change: Partial<SimulationSnapshot>): void {
    if (
      Object.entries(change).every(
        ([key, value]) =>
          this.snapshot[key as keyof SimulationSnapshot] === value,
      )
    )
      return;
    this.snapshot = { ...this.snapshot, ...change };
    for (const listener of this.listeners) listener();
  }

  private updateStatus(): void {
    if (this.ended()) return;
    this.publish({
      status: !this.wantsPlay
        ? 'paused'
        : this.delivered && this.remaining() > 0
          ? 'playing'
          : 'loading',
    });
  }

  private schedule(): void {
    if (!this.clockRunning() || this.frame !== undefined) return;
    this.lastFrame ??= this.scheduler.now();
    this.frame = this.scheduler.request(this.onFrame);
  }

  private cancelFrame(): void {
    if (this.frame !== undefined) this.scheduler.cancel(this.frame);
    this.frame = undefined;
    this.lastFrame = undefined;
  }

  private readonly onFrame = (timestamp: number) => {
    this.frame = undefined;
    this.settle(timestamp);
    this.schedule();
  };

  private settle(timestamp: number): void {
    if (this.settling || !this.clockRunning() || this.lastFrame === undefined)
      return;
    this.budget +=
      (Math.max(0, timestamp - this.lastFrame) / 1000) * this.snapshot.speed;
    this.lastFrame = timestamp;
    const count = Math.min(Math.floor(this.budget), MAX_FRAME_CANDLES);
    if (!count) return;
    const seconds: ReplaySecond[] = [];
    this.settling = true;
    try {
      while (seconds.length < count && this.remaining()) {
        const second = this.page[this.index++];
        seconds.push(second);
        if (!this.remaining() && this.nextPage) this.promotePage();
        this.deliverTick(second);
        if (!this.wantsPlay || this.holds || this.hidden || this.ended()) break;
      }
      this.budget -= seconds.length;
      this.deliver(seconds);
      // An execution pause must not leave a backlog that jumps prices on Play.
      if (!this.wantsPlay || this.holds || this.hidden) this.budget %= 1;
    } finally {
      this.settling = false;
    }
    if (this.ended()) return;
    this.prefetch();
    if (!this.remaining()) {
      this.cancelFrame();
      // Network latency is buffering, not simulated elapsed time.
      this.budget = 0;
      if (this.wantsPlay && !this.hasMore && !this.fetching) this.finish();
      else this.updateStatus();
    }
  }

  private deliverTick({ time, quotes }: ReplaySecond): void {
    if (this.disposed) return;
    this.snapshot = { ...this.snapshot, time };
    for (const listener of this.secondListeners) listener(time, quotes);
    const candle = quotes.get(this.datasetId);
    if (candle) for (const listener of this.tickListeners) listener(candle);
  }

  private deliver(seconds: ReplaySecond[]): void {
    if (!seconds.length || this.disposed) return;
    for (const [listener, datasetId] of this.candleListeners) {
      const candles: Candle[] = [];
      for (const { quotes } of seconds) {
        const candle = quotes.get(datasetId);
        if (candle) candles.push(candle);
      }
      listener(candles);
    }
    for (const listener of this.listeners) listener();
  }

  private promotePage(): void {
    if (!this.nextPage) return;
    this.page = this.nextPage;
    this.nextPage = undefined;
    this.index = 0;
  }

  private resume(): void {
    if (this.ended()) return;
    if (
      !this.delivered &&
      this.wantsPlay &&
      !this.holds &&
      !this.hidden &&
      this.remaining()
    ) {
      this.delivered = true;
      const second = this.page[this.index++];
      this.settling = true;
      try {
        this.deliverTick(second);
        this.deliver([second]);
      } finally {
        this.settling = false;
      }
    }
    if (
      this.wantsPlay &&
      !this.holds &&
      !this.hidden &&
      !this.remaining() &&
      !this.hasMore &&
      !this.fetching
    ) {
      if (this.delivered) this.finish();
      else this.fail(new Error('В выбранном периоде нет секундных данных.'));
      return;
    }
    this.updateStatus();
    this.prefetch();
    this.schedule();
  }

  private prefetch(): void {
    if (
      !this.ended() &&
      this.hasMore &&
      !this.fetching &&
      !this.nextPage &&
      this.remaining() <= this.prefetchRemaining
    )
      this.fetchPage();
  }

  private fetchPage(): Promise<void> {
    if (this.ended() || this.fetching || !this.hasMore)
      return Promise.resolve();
    this.fetching = true;
    const request = this.instruments
      ? loadSharedPage(
          this.source,
          this.instruments,
          this.settings.startTime,
          this.settings.endTime,
          this.after,
          this.pageSize,
          this.controller.signal,
        )
      : this.source
          .loadSeconds(
            this.datasetId,
            this.settings.startTime,
            this.settings.endTime,
            this.after,
            this.pageSize,
            this.controller.signal,
          )
          .then(({ candles, hasMore }) => ({
            seconds: candles.map((candle) => ({
              time: candle.time,
              quotes: new Map([[this.datasetId, candle]]),
            })),
            hasMore,
          }));
    return request
      .then((page) => {
        if (this.disposed) return;
        this.fetching = false;
        this.hasMore = page.hasMore && page.seconds.length > 0;
        this.after = page.seconds.at(-1)?.time ?? this.after;
        this.nextPage = page.seconds;
        if (!this.remaining()) this.promotePage();
        this.resume();
      })
      .catch((cause: unknown) => {
        if (this.disposed) return;
        this.fetching = false;
        this.fail(cause);
      });
  }

  private finish(): void {
    this.cancelFrame();
    this.publish({ status: 'finished' });
  }

  private fail(cause: unknown): void {
    this.cancelFrame();
    this.publish({
      status: 'error',
      error:
        cause instanceof Error
          ? cause.message
          : 'Не удалось прочитать секундные данные симуляции.',
    });
  }
}
