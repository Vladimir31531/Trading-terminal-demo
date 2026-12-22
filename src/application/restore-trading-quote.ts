import type { SavedSimulation } from '../domain/saved-simulation';
import type { MarketRepository } from './market-repository';
import { loadSharedPage } from './replay-page';

export async function hydrateRestoredTradingQuote(
  saved: SavedSimulation,
  source: Pick<MarketRepository, 'loadSeconds'>,
): Promise<SavedSimulation> {
  const { snapshot } = saved.trading;
  if (saved.instruments) {
    if (!saved.replay.delivered || snapshot.currentPrices) return saved;
    const time = saved.replay.time;
    const { seconds } = await loadSharedPage(
      source,
      saved.instruments,
      saved.settings.startTime,
      time,
      time === saved.settings.startTime ? undefined : time - 1,
      1,
      new AbortController().signal,
    );
    const prices = new Map<string, number>();
    for (const instrument of saved.instruments) {
      const quote = seconds[0].quotes.get(instrument.datasetId);
      if (quote) prices.set(instrument.id, quote.close);
    }
    return {
      ...saved,
      trading: {
        ...saved.trading,
        snapshot: {
          ...snapshot,
          currentPrices: Object.fromEntries(prices),
          currentPrice: prices.get(
            snapshot.activeInstrumentId ?? saved.instrument.id,
          ),
        },
      },
    };
  }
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
