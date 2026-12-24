import type { Instrument } from '../domain/market';
import {
  overlapsSimulation,
  type SimulationSettings,
} from '../domain/simulation';
import type { MarketRepository } from './market-repository';

export function selectSimulationInstruments(
  catalog: readonly Instrument[],
  current: Instrument,
  ids: readonly string[] | undefined,
) {
  if (ids === undefined) return [current];
  const byId = new Map(catalog.map((item) => [item.id, item]));
  return ids.flatMap((id) => byId.get(id) ?? []);
}

/** Reuse the first real quote in the period for both eligibility and startup. */
export async function checkSimulationAvailability(
  instruments: readonly Instrument[],
  period: Pick<SimulationSettings, 'startTime' | 'endTime'>,
  repository: Pick<MarketRepository, 'loadSeconds'>,
  signal: AbortSignal,
) {
  const unavailable: string[] = [];
  const failed: string[] = [];
  const firstQuotes = new Map<string, number>();
  await Promise.all(
    instruments.map(async (item) => {
      if (!overlapsSimulation(item, period)) {
        unavailable.push(item.id);
        return;
      }
      if (item.firstTime >= period.startTime) {
        firstQuotes.set(item.id, Math.ceil(item.firstTime));
        return;
      }
      try {
        const page = await repository.loadSeconds(
          item.datasetId,
          period.startTime,
          period.endTime,
          undefined,
          1,
          signal,
        );
        const first = page.candles[0];
        if (first) firstQuotes.set(item.id, Math.ceil(first.time));
        else unavailable.push(item.id);
      } catch (cause) {
        if (signal.aborted) throw cause;
        // A missing local file must not prevent starting other instruments.
        failed.push(item.ticker);
        unavailable.push(item.id);
      }
    }),
  );
  function prepareStart(selected: readonly Instrument[]) {
    const participants = selected.filter((item) => firstQuotes.has(item.id));
    let firstQuoteTime = Infinity;
    let primary = 0;
    for (const [index, item] of participants.entries()) {
      const time = firstQuotes.get(item.id);
      if (time !== undefined && time < firstQuoteTime) {
        firstQuoteTime = time;
        primary = index;
      }
    }
    if (primary) participants.unshift(...participants.splice(primary, 1));
    return {
      participants,
      firstQuoteTime: participants.length ? firstQuoteTime : period.startTime,
    };
  }
  return { ...period, unavailable, failed, prepareStart };
}
