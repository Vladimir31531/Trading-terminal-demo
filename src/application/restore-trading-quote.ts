import type { SavedSimulation } from '../domain/saved-simulation';
import type { MarketRepository } from './market-repository';

export async function hydrateRestoredTradingQuote(
  saved: SavedSimulation,
  source: Pick<MarketRepository, 'loadSeconds'>,
): Promise<SavedSimulation> {
  if (
    saved.trading.snapshot.currentPrice !== undefined ||
    !saved.replay.delivered
  )
    return saved;
  const time = saved.replay.time;
  const page = await source.loadSeconds(
    saved.instrument.datasetId,
    time,
    time,
    undefined,
    1,
  );
  const candle = page.candles[0];
  if (!candle || candle.time !== time || !Number.isFinite(candle.close))
    throw new Error('Не удалось загрузить текущую цену сохранённой симуляции.');
  return {
    ...saved,
    trading: {
      ...saved.trading,
      snapshot: { ...saved.trading.snapshot, currentPrice: candle.close },
    },
  };
}
