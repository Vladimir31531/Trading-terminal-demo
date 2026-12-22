import type { Candle, Instrument } from '../domain/market';
import type { MarketRepository } from './market-repository';

export interface ReplaySecond {
  time: number;
  quotes: ReadonlyMap<string, Candle>;
}

/** Fetch the same bounded UTC window for every participating feed. A missing
 * second advances the clock without creating a price or a synthetic bar. */
export async function loadSharedPage(
  source: Pick<MarketRepository, 'loadSeconds'>,
  instruments: readonly Instrument[],
  startTime: number,
  endTime: number,
  after: number | undefined,
  limit: number,
  signal: AbortSignal,
): Promise<{ seconds: ReplaySecond[]; hasMore: boolean }> {
  const from = after === undefined ? startTime : after + 1;
  if (from > endTime) return { seconds: [], hasMore: false };
  const through = Math.min(endTime, from + limit - 1);
  const seconds = Array.from({ length: through - from + 1 }, (_, offset) => ({
    time: from + offset,
    quotes: new Map<string, Candle>(),
  }));
  await Promise.all(
    instruments.map(async ({ datasetId, firstTime, lastTime }) => {
      const start = Math.max(after ?? startTime, firstTime);
      const end = Math.min(through, lastTime);
      if (start > end || (after !== undefined && end <= after)) return;
      let cursor = after;
      while (true) {
        const { candles, hasMore } = await source.loadSeconds(
          datasetId,
          start,
          end,
          cursor,
          limit,
          signal,
        );
        for (const candle of candles) {
          // CSV timestamps can include milliseconds. Only reveal them once
          // the shared clock has reached the end of that interval.
          const { quotes } = seconds[Math.ceil(candle.time) - from];
          const previous = quotes.get(datasetId);
          quotes.set(
            datasetId,
            previous
              ? {
                  ...candle,
                  open: previous.open,
                  high: Math.max(previous.high, candle.high),
                  low: Math.min(previous.low, candle.low),
                }
              : candle,
          );
        }
        if (!hasMore || !candles.length) return;
        cursor = candles.at(-1)?.time;
      }
    }),
  );
  return { seconds, hasMore: through < endTime };
}
