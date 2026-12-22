import type { Instrument } from '../domain/market';
import {
  overlapsSimulation,
  type SimulationSettings,
} from '../domain/simulation';
import type { MarketRepository } from './market-repository';

/** A file boundary in the requested period guarantees a quote. Only an
 * interior interval might fall entirely inside a market closure. */
export async function checkSimulationAvailability(
  instruments: readonly Instrument[],
  period: Pick<SimulationSettings, 'startTime' | 'endTime'>,
  repository: Pick<MarketRepository, 'loadSeconds'>,
  signal: AbortSignal,
) {
  const unavailable: string[] = [];
  const failed: string[] = [];
  await Promise.all(
    instruments.map(async (item) => {
      if (!overlapsSimulation(item, period)) {
        unavailable.push(item.id);
        return;
      }
      if (item.firstTime >= period.startTime || item.lastTime <= period.endTime)
        return;
      try {
        const page = await repository.loadSeconds(
          item.datasetId,
          period.startTime,
          period.endTime,
          undefined,
          1,
          signal,
        );
        if (!page.candles.length) unavailable.push(item.id);
      } catch (cause) {
        if (signal.aborted) throw cause;
        // A missing local file must not prevent starting other instruments.
        failed.push(item.ticker);
        unavailable.push(item.id);
      }
    }),
  );
  return { ...period, unavailable, failed };
}
