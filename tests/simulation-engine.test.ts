import { describe, expect, test } from 'bun:test';
import type { MarketRepository } from '../src/application/market-repository';
import {
  checkSimulationAvailability,
  selectSimulationInstruments,
} from '../src/application/simulation-availability';
import {
  SimulationEngine,
  type SimulationScheduler,
} from '../src/application/simulation-engine';
import { FAST_FORWARD_SPEED } from '../src/components/use-simulation-shortcuts';
import type { Candle, HistoryPage, Instrument } from '../src/domain/market';
import {
  aggregateReplayCandle,
  type SimulationSettings,
  validateSimulationInstruments,
  validateSimulationSettings,
} from '../src/domain/simulation';

const candle = (time: number, close = time): Candle => ({
  time,
  open: close - 1,
  high: close + 2,
  low: close - 2,
  close,
});
const settings: SimulationSettings = {
  startTime: 100,
  endTime: 1000,
  speed: 1,
};
const flush = async () => {
  await Promise.resolve();
  await Promise.resolve();
};

class Frames implements SimulationScheduler {
  private time = 0;
  private id = 0;
  private callbacks = new Map<number, (timestamp: number) => void>();
  now = () => this.time;
  request = (callback: (timestamp: number) => void) => {
    this.callbacks.set(++this.id, callback);
    return this.id;
  };
  cancel = (id: number) => {
    this.callbacks.delete(id);
  };
  elapse(milliseconds: number) {
    this.time += milliseconds;
  }
  advance(milliseconds: number) {
    this.elapse(milliseconds);
    const callbacks = [...this.callbacks.values()];
    this.callbacks.clear();
    for (const callback of callbacks) callback(this.time);
  }
  get pending() {
    return this.callbacks.size;
  }
}

function deferred<T>() {
  let resolve!: (value: T) => void;
  let reject!: (reason: unknown) => void;
  const promise = new Promise<T>((yes, no) => {
    resolve = yes;
    reject = no;
  });
  return { promise, resolve, reject };
}

const page = (candles: Candle[], hasMore = false): HistoryPage => ({
  candles,
  hasMore,
  hasNewer: false,
});

function source(candles: Candle[]) {
  const requests: { after?: number; limit?: number; signal?: AbortSignal }[] =
    [];
  const repository: Pick<MarketRepository, 'loadSeconds'> = {
    async loadSeconds(_dataset, from, through, after, limit = 800, signal) {
      requests.push({ after, limit, signal });
      const available = candles.filter(
        (bar) =>
          bar.time >= from &&
          bar.time <= through &&
          (after === undefined || bar.time > after),
      );
      return page(available.slice(0, limit), available.length > limit);
    },
  };
  return { repository, requests };
}

describe('simulation settings and replay aggregation', () => {
  const bounds = { firstTime: 100, lastTime: 1000 };

  test('accepts inclusive bounds and finite positive speeds without a fixed maximum', () => {
    expect(() => validateSimulationSettings(settings, bounds)).not.toThrow();
    for (const speed of [0.01, 2, 10, 100_000])
      expect(() =>
        validateSimulationSettings({ ...settings, speed }, bounds),
      ).not.toThrow();
  });

  test.each([
    { startTime: Number.NaN },
    { firstQuoteTime: 99 },
    { firstQuoteTime: 1001 },
    { firstQuoteTime: 101.5 },
    { endTime: Number.POSITIVE_INFINITY },
    { startTime: 99 },
    { endTime: 1001 },
    { endTime: 100 },
    { startTime: 1001 },
    { speed: 0 },
    { speed: -1 },
    { speed: Number.NaN },
    { speed: Number.POSITIVE_INFINITY },
  ])('rejects invalid dates, range or speed: %j', (change) => {
    expect(() =>
      validateSimulationSettings({ ...settings, ...change }, bounds),
    ).toThrow();
  });

  test('retains actual second OHLC, ending price always comes from Close', () => {
    const first = { time: 120, open: 10, high: 16, low: 8, close: 12 };
    const second = { time: 121, open: 12, high: 17, low: 9, close: 11 };
    const initial = aggregateReplayCandle(undefined, first, '1m');
    expect(aggregateReplayCandle(initial, second, '1m')).toEqual({
      time: 120,
      open: 10,
      high: 17,
      low: 8,
      close: 11,
    });
    expect(initial).toEqual(first);
  });

  test('starts a new UTC candle at timeframe boundaries, including calendar months', () => {
    const previous = candle(Date.parse('2026-01-31T23:59:59Z') / 1000);
    const next = candle(Date.parse('2026-02-01T00:00:00Z') / 1000, 20);
    expect(aggregateReplayCandle(previous, next, '1M')).toEqual(next);
    expect(aggregateReplayCandle(candle(120), candle(180), '1m')).toEqual(
      candle(180),
    );
  });
});

describe('shared UTC replay', () => {
  const period = { startTime: 100, endTime: 106, speed: 1 };
  function market(id: string, firstTime: number, lastTime: number): Instrument {
    return {
      id,
      datasetId: `${id}-data`,
      firstTime,
      lastTime,
      ticker: id,
      pointSize: 1,
      fileName: `${id}.csv`,
      fileSize: 100,
      rowCount: 2,
      createdAt: 1,
    };
  }
  const a = market('a', 99, 102);
  const b = market('b', 104, 108);

  test('accepts partial coverage and exact endpoints, rejects empty, duplicated or disjoint selections', () => {
    expect(() =>
      validateSimulationInstruments(period, [
        a,
        b,
        market('left', 90, 100),
        market('right', 106, 202),
      ]),
    ).not.toThrow();
    for (const invalid of [
      [],
      [a, a],
      [market('before', 1, 99)],
      [market('after', 107, 200)],
    ]) {
      expect(() => validateSimulationInstruments(period, invalid)).toThrow();
    }
  });

  test('manual picks replace the current chart, retaining pick order on equal quotes', () => {
    const current = market('gold', 200, 300);
    const catalog = [current, a, b];
    expect(selectSimulationInstruments(catalog, current, undefined)).toEqual([
      current,
    ]);
    expect(selectSimulationInstruments(catalog, current, [])).toEqual([]);
    expect(selectSimulationInstruments(catalog, current, ['b', 'a'])).toEqual([
      b,
      a,
    ]);
    expect(
      selectSimulationInstruments(catalog, current, ['b', 'gold']),
    ).toEqual([b, current]);
  });

  test('opens the first quoted selection, skips only the empty lead-in and preserves the requested range', async () => {
    const late = market('eur', 104, 110);
    const early = market('btc', 101.5, 105);
    const other = market('gold', 100, 120);
    const catalog = [other, late, early];
    const selected = selectSimulationInstruments(catalog, other, [
      'eur',
      'btc',
    ]);
    const repository = {
      async loadSeconds(id: string) {
        return page([candle(id === early.datasetId ? 101.5 : 104)]);
      },
    };
    const availability = await checkSimulationAvailability(
      catalog,
      period,
      repository,
      new AbortController().signal,
    );
    const { participants, firstQuoteTime } =
      availability.prepareStart(selected);
    expect(participants).toEqual([early, late]);
    expect(firstQuoteTime).toBe(102);
    const frames = new Frames();
    const engine = new SimulationEngine(
      participants,
      { ...period, firstQuoteTime },
      repository,
      frames,
    );
    const seconds: number[] = [];
    const quotes: number[] = [];
    engine.onSecond((time) => seconds.push(time));
    engine.onCandle((bar) => quotes.push(bar.time));
    await engine.start();
    expect(engine.getSnapshot().time).toBe(102);
    expect(engine.settings.startTime).toBe(100);
    expect(quotes).toEqual([101.5]);
    frames.advance(2000);
    expect(seconds).toEqual([102, 103, 104]);
    engine.destroy();
  });

  test('saving before the first tick retains the first quote, saving later retains the exact cursor', async () => {
    const config = { ...period, firstQuoteTime: 104 };
    const { repository } = source([candle(104), candle(106)]);
    const frames = new Frames();
    const initial = new SimulationEngine([b], config, repository, frames);
    initial.pause();
    await initial.start();
    const saved = initial.exportCheckpoint();
    initial.destroy();
    const resumed = SimulationEngine.restore(
      [b],
      config,
      repository,
      saved,
      frames,
    );
    await resumed.start();
    resumed.play();
    expect(resumed.getSnapshot().time).toBe(104);
    frames.advance(1000);
    const between = resumed.exportCheckpoint();
    resumed.destroy();
    const again = SimulationEngine.restore(
      [b],
      config,
      repository,
      between,
      frames,
    );
    await again.start();
    again.play();
    expect(again.getSnapshot().time).toBe(105);
    frames.advance(1000);
    expect(again.getSnapshot().time).toBe(106);
    again.destroy();
  });

  test('checks interior gaps with a single record and keeps other markets available when a file is missing', async () => {
    const checked: string[] = [];
    const result = await checkSimulationAvailability(
      [
        a,
        b,
        market('past', 80, 90),
        market('gap', 90, 120),
        market('covered', 80, 130),
        market('missing', 10, 150),
      ],
      period,
      {
        async loadSeconds(dataset, start, end, after, limit, signal) {
          checked.push(dataset);
          expect([start, end, after, limit, signal?.aborted]).toEqual([
            100,
            106,
            undefined,
            1,
            false,
          ]);
          if (dataset === 'missing-data') throw new Error('file missing');
          return page(dataset === 'gap-data' ? [] : [candle(102)]);
        },
      },
      new AbortController().signal,
    );
    expect(checked).toEqual([
      'a-data',
      'gap-data',
      'covered-data',
      'missing-data',
    ]);
    expect(result.unavailable.sort()).toEqual(['gap', 'missing', 'past']);
    expect(result.failed).toEqual(['missing']);
    const covered = market('covered', 80, 130);
    expect(
      result.prepareStart([b, covered, a, market('gap', 90, 120)]),
    ).toEqual({
      participants: [covered, b, a],
      firstQuoteTime: 102,
    });
  });

  test('waits for the slow feed, advances through missing seconds, and sends only real prices to each chart', async () => {
    const data = deferred<HistoryPage>();
    const frames = new Frames();
    const engine = new SimulationEngine(
      [a, b],
      period,
      {
        async loadSeconds(id, start, end) {
          if (id === b.datasetId) {
            expect([start, end]).toEqual([104, 106]);
            return data.promise;
          }
          expect([start, end]).toEqual([100, 102]);
          return page([candle(100, 9), candle(102, 11)]);
        },
      },
      frames,
    );
    const timeline: number[] = [];
    const first: number[] = [];
    const second: number[] = [];
    engine.onSecond((time) => timeline.push(time));
    engine.onCandles(
      (bars) => first.push(...bars.map((bar) => bar.close)),
      a.datasetId,
    );
    engine.onCandles(
      (bars) => second.push(...bars.map((bar) => bar.close)),
      b.datasetId,
    );
    const loading = engine.start();
    await flush();
    expect(timeline).toEqual([]);
    data.resolve(page([candle(104, 410), candle(106, 412)]));
    await loading;
    frames.advance(3000);
    expect(engine.getSnapshot()).toMatchObject({
      time: 103,
      status: 'playing',
    });
    expect(first).toEqual([9, 11]);
    expect(second).toEqual([]);
    frames.advance(3000);
    expect(timeline).toEqual([100, 101, 102, 103, 104, 105, 106]);
    expect(first).toEqual([9, 11]);
    expect(second).toEqual([410, 412]);
    expect(engine.getSnapshot()).toMatchObject({
      time: 106,
      status: 'finished',
    });
    engine.destroy();
  });

  test('resumes within a gap with bounded pages and an exclusive cursor, including subsecond records', async () => {
    const frames = new Frames();
    const quotes = source([
      candle(104, 5),
      candle(104.25, 6),
      candle(104.5, 7),
      candle(105, 8),
      candle(106, 9),
    ]);
    const engine = SimulationEngine.restore(
      [a, b],
      period,
      { ...quotes.repository, replayPageSize: 2 },
      { time: 103, speed: 1, delivered: true, budget: 0 },
      frames,
    );
    const received: Candle[] = [];
    engine.onCandles((bars) => received.push(...bars), b.datasetId);
    await engine.start();
    expect(received).toEqual([]);
    engine.play();
    frames.advance(1000);
    expect(received).toEqual([candle(104, 5)]);
    await flush();
    frames.advance(1000);
    expect(received[1]).toEqual({
      time: 105,
      open: 5,
      low: 4,
      high: 10,
      close: 8,
    });
    frames.advance(1000);
    expect(received.at(-1)).toEqual(candle(106, 9));
    expect(quotes.requests.map(({ after, limit }) => [after, limit])).toEqual([
      [103, 2],
      [104.25, 2],
      [105, 2],
    ]);
    engine.destroy();
  });
});

describe('simulation engine', () => {
  test('execution pauses interrupt a fast batch at the exact source second and discard its backlog', async () => {
    const frames = new Frames();
    const engine = new SimulationEngine(
      'dataset',
      { ...settings, speed: 1000 },
      source(Array.from({ length: 20 }, (_, index) => candle(100 + index)))
        .repository,
      frames,
    );
    const ticks: number[] = [];
    const batches: number[][] = [];
    engine.onCandle((bar) => {
      ticks.push(bar.time);
      expect(engine.getSnapshot().time).toBe(bar.time);
      if (bar.time === 103) engine.pause();
    });
    engine.onCandles((bars) => batches.push(bars.map((bar) => bar.time)));
    await engine.start();

    frames.advance(800.5);

    expect(engine.getSnapshot()).toMatchObject({
      time: 103,
      status: 'paused',
    });
    expect(ticks).toEqual([100, 101, 102, 103]);
    expect(batches).toEqual([[100], [101, 102, 103]]);
    expect(engine.exportCheckpoint().budget).toBe(0.5);
    expect(frames.pending).toBe(0);
    frames.advance(60_000);
    engine.setSpeed(1);
    engine.play();
    frames.advance(499);
    expect(engine.getSnapshot().time).toBe(103);
    frames.advance(1);
    expect(engine.getSnapshot().time).toBe(104);
    expect(ticks).toEqual([100, 101, 102, 103, 104]);
    engine.destroy();
  });

  test('an execution pause on the first candle does not deliver future candles', async () => {
    const frames = new Frames();
    const engine = new SimulationEngine(
      'dataset',
      settings,
      source([candle(100), candle(101)]).repository,
      frames,
    );
    const received: number[] = [];
    const unsubscribe = engine.onCandle(() => engine.pause());
    engine.onCandles((bars) => received.push(...bars.map((bar) => bar.time)));
    await engine.start();
    expect(engine.getSnapshot()).toMatchObject({
      time: 100,
      status: 'paused',
    });
    expect(received).toEqual([100]);
    expect(frames.pending).toBe(0);
    unsubscribe();
    engine.play();
    frames.advance(1000);
    expect(received).toEqual([100, 101]);
    expect(engine.getSnapshot().status).toBe('finished');
    engine.destroy();
  });

  test('execution pauses across prefetched pages retain the untouched next record', async () => {
    const frames = new Frames();
    const data = source(
      Array.from({ length: 1602 }, (_, index) => candle(100 + index)),
    );
    const engine = new SimulationEngine(
      'dataset',
      { ...settings, endTime: 2000, speed: 1000 },
      data.repository,
      frames,
    );
    const received: number[] = [];
    engine.onCandle((bar) => {
      if (bar.time === 900) engine.pause();
    });
    engine.onCandles((bars) => received.push(...bars.map((bar) => bar.time)));
    await engine.start();
    frames.advance(600);
    await flush();
    expect(data.requests.map((request) => request.after)).toEqual([
      undefined,
      899,
    ]);
    frames.advance(800);
    expect(engine.getSnapshot()).toMatchObject({
      time: 900,
      status: 'paused',
    });
    expect(received).toEqual(
      Array.from({ length: 801 }, (_, index) => 100 + index),
    );
    engine.setSpeed(1);
    engine.play();
    frames.advance(1000);
    expect(received.at(-1)).toBe(901);
    expect(new Set(received).size).toBe(received.length);
    engine.destroy();
  });

  test('pausing on the last source candle defers completion until explicit Play', async () => {
    const frames = new Frames();
    const engine = new SimulationEngine(
      'dataset',
      settings,
      source([candle(100), candle(101)]).repository,
      frames,
    );
    let completed = 0;
    engine.onCandle((bar) => {
      if (bar.time === 101) engine.pause();
    });
    engine.subscribe(() => {
      if (engine.getSnapshot().status === 'finished') completed++;
    });
    await engine.start();
    frames.advance(1000);
    expect(engine.getSnapshot()).toMatchObject({
      time: 101,
      status: 'paused',
    });
    expect(engine.exportCheckpoint().time).toBe(101);
    expect(completed).toBe(0);
    engine.play();
    expect(engine.getSnapshot().status).toBe('finished');
    expect(completed).toBe(1);
    engine.destroy();
  });

  test('pausing from a chart batch callback cannot recursively deliver the same elapsed time', async () => {
    const frames = new Frames();
    const engine = new SimulationEngine(
      'dataset',
      settings,
      source([100, 101, 102, 103, 104].map((time) => candle(time))).repository,
      frames,
    );
    const received: number[] = [];
    engine.onCandles((bars) => {
      received.push(...bars.map((bar) => bar.time));
      if (bars.at(-1)?.time === 102) engine.pause();
    });
    await engine.start();
    frames.advance(2000);
    expect(received).toEqual([100, 101, 102]);
    expect(engine.getSnapshot().status).toBe('paused');
    engine.play();
    frames.advance(1000);
    expect(received).toEqual([100, 101, 102, 103]);
    engine.destroy();
  });

  test('awaiting restored preparation reports a read error without delivering candles', async () => {
    const frames = new Frames();
    const loading = deferred<HistoryPage>();
    const restored = SimulationEngine.restore(
      'dataset',
      settings,
      { loadSeconds: () => loading.promise },
      { time: 101, speed: 1, delivered: true, budget: 0.5 },
      frames,
    );
    const received: Candle[] = [];
    restored.onCandles((candles) => received.push(...candles));
    const preparation = restored.start();
    expect(restored.start()).toBe(preparation);
    loading.reject(new Error('Сервис истории недоступен.'));
    await preparation;
    expect(restored.getSnapshot()).toMatchObject({
      status: 'error',
      time: 101,
      error: 'Сервис истории недоступен.',
    });
    expect(received).toEqual([]);
    expect(frames.pending).toBe(0);
    restored.destroy();
  });

  test('delivers the first available second immediately, then batches elapsed ticks', async () => {
    const frames = new Frames();
    const data = source(
      Array.from({ length: 20 }, (_, index) => candle(103 + index)),
    );
    const engine = new SimulationEngine(
      'dataset',
      settings,
      data.repository,
      frames,
    );
    const batches: Candle[][] = [];
    engine.onCandles((candles) => batches.push(candles));
    const initial = engine.getSnapshot();
    expect(initial.time).toBe(100);
    expect(engine.getSnapshot()).toBe(initial);
    engine.start();
    engine.start();
    await flush();
    expect(batches.map((batch) => batch.map((bar) => bar.time))).toEqual([
      [103],
    ]);
    expect(engine.getSnapshot()).toMatchObject({
      status: 'playing',
      time: 103,
    });
    frames.advance(999);
    expect(engine.getSnapshot().time).toBe(103);
    frames.advance(3001);
    expect(batches[1].map((bar) => bar.time)).toEqual([104, 105, 106, 107]);
    expect(data.requests).toHaveLength(1);
    engine.destroy();
  });

  test('changes speed using elapsed time at the old rate and retains fractional progress', async () => {
    const frames = new Frames();
    const data = source([100, 101, 102, 103].map((time) => candle(time)));
    const engine = new SimulationEngine(
      'dataset',
      settings,
      data.repository,
      frames,
    );
    engine.start();
    await flush();
    frames.elapse(500);
    engine.setSpeed(2);
    frames.advance(250);
    expect(engine.getSnapshot()).toMatchObject({ time: 101, speed: 2 });
    engine.pause();
    frames.advance(60_000);
    expect(engine.getSnapshot()).toMatchObject({ time: 101, status: 'paused' });
    engine.play();
    frames.advance(500);
    expect(engine.getSnapshot().time).toBe(102);
    expect(engine.settings.speed).toBe(1);
    engine.destroy();
  });

  test('the fast-forward shortcut advances one replay second per millisecond', async () => {
    const frames = new Frames();
    const engine = new SimulationEngine(
      'dataset',
      settings,
      source(Array.from({ length: 250 }, (_, i) => candle(100 + i))).repository,
      frames,
    );
    await engine.start();
    engine.setSpeed(FAST_FORWARD_SPEED);
    frames.advance(20);
    expect(engine.getSnapshot().time).toBe(120);
    engine.setSpeed(settings.speed);
    frames.advance(1000);
    expect(engine.getSnapshot().time).toBe(121);
    engine.destroy();
  });

  test('pause freezes a partially elapsed second and resumes without catching up', async () => {
    const frames = new Frames();
    const data = source([100, 101, 102].map((time) => candle(time)));
    const engine = new SimulationEngine(
      'dataset',
      settings,
      data.repository,
      frames,
    );
    engine.start();
    await flush();
    frames.elapse(400);
    engine.pause();
    frames.elapse(100_000);
    engine.play();
    frames.advance(599);
    expect(engine.getSnapshot().time).toBe(100);
    frames.advance(1);
    expect(engine.getSnapshot().time).toBe(101);
    engine.destroy();
  });

  test('nested chart holds block even the initial tick and releases are idempotent', async () => {
    const frames = new Frames();
    const data = source([100, 101, 102].map((time) => candle(time)));
    const engine = new SimulationEngine(
      'dataset',
      settings,
      data.repository,
      frames,
    );
    const received: Candle[] = [];
    engine.onCandles((candles) => received.push(...candles));
    const releaseFirst = engine.hold();
    const releaseSecond = engine.hold();
    engine.start();
    await flush();
    expect(received).toEqual([]);
    expect(frames.pending).toBe(0);
    frames.elapse(1_000_000);
    releaseFirst();
    releaseFirst();
    expect(received).toEqual([]);
    releaseSecond();
    expect(received.map((bar) => bar.time)).toEqual([100]);
    frames.advance(1000);
    expect(received.map((bar) => bar.time)).toEqual([100, 101]);
    engine.destroy();
  });

  test('a hold retains Play/Pause intent and discards time spent rebuilding a chart', async () => {
    const frames = new Frames();
    const data = source([100, 101, 102].map((time) => candle(time)));
    const engine = new SimulationEngine(
      'dataset',
      settings,
      data.repository,
      frames,
    );
    engine.start();
    await flush();
    frames.advance(200);
    const release = engine.hold();
    frames.elapse(80_000);
    engine.pause();
    release();
    expect(engine.getSnapshot()).toMatchObject({ time: 100, status: 'paused' });
    expect(frames.pending).toBe(0);
    engine.play();
    frames.advance(800);
    expect(engine.getSnapshot().time).toBe(101);
    engine.destroy();
  });

  test('jumps to the next available record across market closures and stops at end', async () => {
    const frames = new Frames();
    const data = source([99, 100, 1000, 1001].map((time) => candle(time)));
    const engine = new SimulationEngine(
      'dataset',
      settings,
      data.repository,
      frames,
    );
    const received: number[] = [];
    engine.onCandles((candles) =>
      received.push(...candles.map((bar) => bar.time)),
    );
    engine.start();
    await flush();
    frames.advance(1000);
    expect(received).toEqual([100, 1000]);
    expect(engine.getSnapshot()).toMatchObject({
      time: 1000,
      status: 'finished',
    });
    expect(frames.pending).toBe(0);
    engine.play();
    frames.advance(10_000);
    expect(received).toEqual([100, 1000]);
    engine.destroy();
  });

  test('prefetches only one bounded page and uses exclusive source cursors', async () => {
    const frames = new Frames();
    const data = source(
      Array.from({ length: 2500 }, (_, index) => candle(100 + index)),
    );
    const engine = new SimulationEngine(
      'dataset',
      { ...settings, endTime: 3000, speed: 1000 },
      data.repository,
      frames,
    );
    engine.start();
    await flush();
    expect(data.requests.map((request) => request.after)).toEqual([undefined]);
    frames.advance(600);
    await flush();
    expect(data.requests.map((request) => request.after)).toEqual([
      undefined,
      899,
    ]);
    frames.advance(0);
    await flush();
    expect(data.requests).toHaveLength(2);
    frames.advance(800);
    await flush();
    expect(data.requests.map((request) => request.after)).toEqual([
      undefined,
      899,
      1699,
    ]);
    expect(data.requests.every((request) => request.limit === 800)).toBe(true);
    engine.destroy();
  });

  test('cloud pages start one prefetch with half a page left and abort that request on destroy', async () => {
    const frames = new Frames();
    const next = deferred<HistoryPage>();
    const requests: { after?: number; limit?: number; signal?: AbortSignal }[] =
      [];
    const repository: Pick<MarketRepository, 'loadSeconds' | 'replayPageSize'> =
      {
        replayPageSize: 5000,
        async loadSeconds(_dataset, _from, _through, after, limit, signal) {
          requests.push({ after, limit, signal });
          return requests.length === 1
            ? page(
                Array.from({ length: 5000 }, (_, index) => candle(100 + index)),
                true,
              )
            : next.promise;
        },
      };
    const engine = new SimulationEngine(
      'dataset',
      { ...settings, endTime: 20000, speed: 1000 },
      repository,
      frames,
    );
    const batches: number[] = [];
    engine.onCandles((candles) => batches.push(candles.length));
    await engine.start();
    for (let frame = 0; frame < 3; frame++) frames.advance(800);
    expect(requests).toHaveLength(1);
    frames.advance(99);
    expect(batches.reduce((sum, size) => sum + size, 0)).toBe(2500);
    expect(requests.map(({ after, limit }) => ({ after, limit }))).toEqual([
      { after: undefined, limit: 5000 },
      { after: 5099, limit: 5000 },
    ]);
    frames.advance(800);
    frames.advance(800);
    expect(requests).toHaveLength(2);
    expect(batches.every((size) => size <= 800)).toBe(true);
    const time = engine.getSnapshot().time;
    engine.destroy();
    expect(requests[1].signal?.aborted).toBe(true);
    next.resolve(page([candle(5100)]));
    await flush();
    expect(engine.getSnapshot().time).toBe(time);
  });

  test('restores a cloud replay paused using its large page and the exclusive saved cursor', async () => {
    const frames = new Frames();
    const data = source(
      Array.from({ length: 11000 }, (_, index) => candle(100 + index)),
    );
    const engine = SimulationEngine.restore(
      'dataset',
      { ...settings, endTime: 20000 },
      { ...data.repository, replayPageSize: 5000 },
      { time: 1500, speed: 1, delivered: true, budget: 0.25 },
      frames,
    );
    const received: number[] = [];
    engine.onCandles((candles) =>
      received.push(...candles.map((bar) => bar.time)),
    );
    await engine.start();
    expect(data.requests.map(({ after, limit }) => ({ after, limit }))).toEqual(
      [{ after: 1500, limit: 5000 }],
    );
    expect(engine.getSnapshot()).toMatchObject({
      time: 1500,
      status: 'paused',
    });
    expect(received).toEqual([]);
    engine.play();
    frames.advance(750);
    expect(received).toEqual([1501]);
    engine.destroy();
  });

  test('network buffering freezes the clock and resumes without a price burst', async () => {
    const frames = new Frames();
    const next = deferred<HistoryPage>();
    let calls = 0;
    const repository: Pick<MarketRepository, 'loadSeconds'> = {
      loadSeconds: async () => {
        calls++;
        return calls === 1
          ? page([candle(100), candle(101)], true)
          : next.promise;
      },
    };
    const engine = new SimulationEngine(
      'dataset',
      settings,
      repository,
      frames,
    );
    engine.start();
    await flush();
    expect(calls).toBe(2);
    frames.advance(1000);
    expect(engine.getSnapshot()).toMatchObject({
      time: 101,
      status: 'loading',
    });
    frames.elapse(90_000);
    next.resolve(page([candle(102), candle(103)]));
    await flush();
    expect(engine.getSnapshot()).toMatchObject({
      time: 101,
      status: 'playing',
    });
    frames.advance(999);
    expect(engine.getSnapshot().time).toBe(101);
    frames.advance(1);
    expect(engine.getSnapshot().time).toBe(102);
    engine.destroy();
  });

  test('delivers the inclusive last record across a page boundary before finishing', async () => {
    const frames = new Frames();
    const data = source(
      Array.from({ length: 802 }, (_, index) => candle(100 + index)),
    );
    const engine = new SimulationEngine(
      'dataset',
      { ...settings, endTime: 900, speed: 1000 },
      data.repository,
      frames,
    );
    const received: number[] = [];
    engine.onCandles((candles) =>
      received.push(...candles.map((bar) => bar.time)),
    );
    engine.start();
    await flush();
    frames.advance(600);
    await flush();
    frames.advance(200);
    expect(received).toEqual(
      Array.from({ length: 801 }, (_, index) => 100 + index),
    );
    expect(engine.getSnapshot()).toMatchObject({
      time: 900,
      status: 'finished',
    });
    expect(frames.pending).toBe(0);
    engine.destroy();
  });

  test('background visibility suspends replay without a backlog on return', async () => {
    class Visibility extends EventTarget {
      hidden = false;
    }
    const original = Object.getOwnPropertyDescriptor(globalThis, 'document');
    const visibility = new Visibility();
    Object.defineProperty(globalThis, 'document', {
      configurable: true,
      value: visibility,
    });
    const frames = new Frames();
    const engine = new SimulationEngine(
      'dataset',
      settings,
      source([candle(100), candle(101), candle(102)]).repository,
      frames,
    );
    try {
      engine.start();
      await flush();
      frames.advance(400);
      visibility.hidden = true;
      visibility.dispatchEvent(new Event('visibilitychange'));
      expect(frames.pending).toBe(0);
      frames.elapse(100_000);
      visibility.hidden = false;
      visibility.dispatchEvent(new Event('visibilitychange'));
      frames.advance(599);
      expect(engine.getSnapshot().time).toBe(100);
      frames.advance(1);
      expect(engine.getSnapshot()).toMatchObject({
        time: 101,
        status: 'playing',
      });
    } finally {
      engine.destroy();
      if (original) Object.defineProperty(globalThis, 'document', original);
      else Reflect.deleteProperty(globalThis, 'document');
    }
  });

  test('pause while buffering prevents playback when the page arrives', async () => {
    const frames = new Frames();
    const loading = deferred<HistoryPage>();
    const engine = new SimulationEngine(
      'dataset',
      settings,
      { loadSeconds: () => loading.promise },
      frames,
    );
    engine.start();
    engine.pause();
    loading.resolve(page([candle(103), candle(104)]));
    await flush();
    expect(engine.getSnapshot()).toMatchObject({ time: 100, status: 'paused' });
    expect(frames.pending).toBe(0);
    engine.play();
    expect(engine.getSnapshot()).toMatchObject({
      time: 103,
      status: 'playing',
    });
    frames.advance(1000);
    expect(engine.getSnapshot()).toMatchObject({
      time: 104,
      status: 'finished',
    });
    engine.destroy();
  });

  test('reports missing seconds and read failures instead of silently continuing', async () => {
    const frames = new Frames();
    const empty = new SimulationEngine(
      'dataset',
      settings,
      source([]).repository,
      frames,
    );
    empty.start();
    await flush();
    expect(empty.getSnapshot()).toMatchObject({
      status: 'error',
      error: 'В выбранном периоде нет секундных данных.',
    });
    empty.destroy();
    const failure = new SimulationEngine(
      'dataset',
      settings,
      {
        loadSeconds: async () => {
          throw new Error('Исходный CSV-файл недоступен.');
        },
      },
      frames,
    );
    failure.start();
    await flush();
    expect(failure.getSnapshot()).toMatchObject({
      status: 'error',
      error: 'Исходный CSV-файл недоступен.',
    });
    expect(frames.pending).toBe(0);
    failure.destroy();
  });

  test('destroy aborts pending I/O and late responses cannot emit prices', async () => {
    const frames = new Frames();
    const loading = deferred<HistoryPage>();
    let signal: AbortSignal | undefined;
    let received = 0;
    const engine = new SimulationEngine(
      'dataset',
      settings,
      {
        loadSeconds: (
          _dataset,
          _from,
          _through,
          _after,
          _limit,
          nextSignal,
        ) => {
          signal = nextSignal;
          return loading.promise;
        },
      },
      frames,
    );
    engine.onCandles(() => received++);
    engine.subscribe(() => received++);
    engine.start();
    engine.destroy();
    expect(signal?.aborted).toBe(true);
    loading.resolve(page([candle(100), candle(101)]));
    await flush();
    engine.play();
    frames.advance(10_000);
    expect(received).toBe(0);
    expect(frames.pending).toBe(0);
  });

  test('unsubscribed chart and UI listeners receive no further events', async () => {
    const frames = new Frames();
    const engine = new SimulationEngine(
      'dataset',
      settings,
      source([candle(100), candle(101), candle(102)]).repository,
      frames,
    );
    let candles = 0;
    let snapshots = 0;
    const removeCandles = engine.onCandles(() => candles++);
    const removeSnapshot = engine.subscribe(() => snapshots++);
    engine.start();
    await flush();
    expect(candles).toBe(1);
    const previousSnapshots = snapshots;
    removeCandles();
    removeSnapshot();
    frames.advance(1000);
    expect(candles).toBe(1);
    expect(snapshots).toBe(previousSnapshots);
    expect(engine.getSnapshot().time).toBe(101);
    engine.destroy();
  });

  test('rejects invalid live speed changes without altering replay', async () => {
    const frames = new Frames();
    const engine = new SimulationEngine(
      'dataset',
      settings,
      source([candle(100), candle(101)]).repository,
      frames,
    );
    engine.start();
    await flush();
    for (const speed of [0, -1, Number.NaN, Number.POSITIVE_INFINITY])
      expect(() => engine.setSpeed(speed)).toThrow();
    expect(engine.getSnapshot().speed).toBe(1);
    engine.destroy();
  });

  test('restores paused at an exclusive cursor with the live speed and fractional progress', async () => {
    const frames = new Frames();
    const data = source([100, 101, 102, 103].map((time) => candle(time)));
    const engine = new SimulationEngine(
      'dataset',
      settings,
      data.repository,
      frames,
    );
    engine.start();
    await flush();
    frames.advance(1500);
    engine.pause();
    engine.setSpeed(2);
    const checkpoint = engine.exportCheckpoint();
    expect(checkpoint).toEqual({
      time: 101,
      speed: 2,
      delivered: true,
      budget: 0.5,
    });
    engine.destroy();

    const restoredFrames = new Frames();
    restoredFrames.elapse(86_400_000);
    const restored = SimulationEngine.restore(
      'dataset',
      settings,
      data.repository,
      checkpoint,
      restoredFrames,
    );
    const received: number[] = [];
    restored.onCandles((candles) =>
      received.push(...candles.map((bar) => bar.time)),
    );
    expect(restored.getSnapshot()).toMatchObject({
      status: 'paused',
      time: 101,
      speed: 2,
    });
    const requestsBeforeStart = data.requests.length;
    expect(restoredFrames.pending).toBe(0);
    restored.start();
    await flush();
    expect(data.requests[requestsBeforeStart].after).toBe(101);
    expect(received).toEqual([]);
    expect(restored.getSnapshot().status).toBe('paused');
    restoredFrames.elapse(86_400_000);
    restored.play();
    restoredFrames.advance(249);
    expect(received).toEqual([]);
    restoredFrames.advance(1);
    expect(received).toEqual([102]);
    expect(restored.getSnapshot().time).toBe(102);
    restored.destroy();
  });

  test('restoring before the first delivery retains the inclusive first candle until Play', async () => {
    const frames = new Frames();
    const data = source([100, 101].map((time) => candle(time)));
    const engine = new SimulationEngine(
      'dataset',
      settings,
      data.repository,
      frames,
    );
    engine.pause();
    const checkpoint = engine.exportCheckpoint();
    expect(checkpoint).toMatchObject({
      time: 100,
      delivered: false,
      budget: 0,
    });
    engine.destroy();

    const restored = SimulationEngine.restore(
      'dataset',
      settings,
      data.repository,
      checkpoint,
      frames,
    );
    const received: number[] = [];
    restored.onCandles((candles) =>
      received.push(...candles.map((bar) => bar.time)),
    );
    restored.start();
    await flush();
    expect(data.requests[0].after).toBeUndefined();
    expect(received).toEqual([]);
    restored.play();
    expect(received).toEqual([100]);
    restored.destroy();
  });

  test('an exhausted restored cursor stays paused until Play finishes it', async () => {
    const frames = new Frames();
    const data = source([candle(100), candle(101)]);
    const engine = SimulationEngine.restore(
      'dataset',
      settings,
      data.repository,
      { time: 101, speed: 1, delivered: true, budget: 0 },
      frames,
    );
    let delivered = 0;
    engine.onCandles(() => delivered++);
    engine.start();
    await flush();
    expect(engine.getSnapshot()).toMatchObject({ status: 'paused', time: 101 });
    expect(delivered).toBe(0);
    expect(frames.pending).toBe(0);
    engine.play();
    expect(engine.getSnapshot().status).toBe('finished');
    expect(delivered).toBe(0);
    engine.destroy();
  });

  test('cannot export completed or failed replay as a resumable checkpoint', async () => {
    const frames = new Frames();
    for (const candles of [[candle(100)], []]) {
      const engine = new SimulationEngine(
        'dataset',
        settings,
        source(candles).repository,
        frames,
      );
      engine.start();
      await flush();
      expect(['finished', 'error']).toContain(engine.getSnapshot().status);
      expect(() => engine.exportCheckpoint()).toThrow();
      engine.destroy();
    }
  });
});
