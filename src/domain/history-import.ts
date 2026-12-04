import type { LegacyArchive } from './history-archive';
import type { Instrument } from './market';
import type { SavedSimulation } from './saved-simulation';
import type { TradeCharacteristic } from './trade-characteristics';
import type {
  ClosedTrade,
  PendingTradeReview,
  TradingSession,
} from './trading';

function validInstrument(value: Instrument): boolean {
  return Boolean(
    value &&
      typeof value.id === 'string' &&
      value.id &&
      typeof value.datasetId === 'string' &&
      value.datasetId &&
      typeof value.fileName === 'string' &&
      value.fileName &&
      Number.isSafeInteger(value.fileSize) &&
      value.fileSize > 0 &&
      Number.isSafeInteger(value.rowCount) &&
      value.rowCount > 0 &&
      Number.isFinite(value.firstTime) &&
      Number.isFinite(value.lastTime) &&
      value.firstTime <= value.lastTime &&
      Number.isFinite(value.pointSize) &&
      value.pointSize > 0 &&
      (value.pricePrecision === undefined ||
        (Number.isInteger(value.pricePrecision) &&
          value.pricePrecision >= 0 &&
          value.pricePrecision <= 8)),
  );
}

/** V1 archives identify their CSV by metadata; ticker/IDs may differ across devices. */
export function compatibleInstrument(
  source: Instrument,
  target: Instrument,
): boolean {
  return (
    validInstrument(source) &&
    validInstrument(target) &&
    source.fileName === target.fileName &&
    source.fileSize === target.fileSize &&
    source.rowCount === target.rowCount &&
    source.firstTime === target.firstTime &&
    source.lastTime === target.lastTime &&
    source.pricePrecision === target.pricePrecision &&
    source.pointSize === target.pointSize
  );
}

export function getArchiveInstruments(archive: LegacyArchive): Instrument[] {
  const instruments = new Map<string, Instrument>();
  const sources = [
    ...(archive.instruments ?? []),
    ...archive.tables.suspendedSimulations.map(
      (item) => (item as SavedSimulation)?.instrument,
    ),
  ];
  for (const instrument of sources) {
    if (!validInstrument(instrument))
      throw new Error('В архиве некорректные данные инструмента.');
    const previous = instruments.get(instrument.id);
    if (
      previous &&
      (previous.datasetId !== instrument.datasetId ||
        !compatibleInstrument(previous, instrument))
    )
      throw new Error(
        `В архиве разные CSV для инструмента «${instrument.ticker}».`,
      );
    instruments.set(instrument.id, instrument);
  }
  return [...instruments.values()];
}

export function defaultInstrumentBindings(
  archive: LegacyArchive,
  cloud: readonly Instrument[],
): Record<string, string> {
  const bindings: Record<string, string> = Object.create(null);
  for (const source of getArchiveInstruments(archive)) {
    const candidates = cloud.filter((target) =>
      compatibleInstrument(source, target),
    );
    const sameId = candidates.find(
      (target) =>
        target.id === source.id && target.datasetId === source.datasetId,
    );
    if (sameId || candidates.length === 1)
      bindings[source.id] = (sameId ?? candidates[0]).id;
  }
  return bindings;
}

/** Clone and remap every reference; original files and existing cloud records stay unchanged. */
export function prepareHistoryImport(
  source: LegacyArchive,
  cloud: readonly Instrument[],
  bindings: Readonly<Record<string, string>>,
  characteristics: readonly TradeCharacteristic[],
): LegacyArchive {
  const archive = structuredClone(source);
  const instruments = getArchiveInstruments(archive);
  const targets = new Map<string, Instrument>();
  for (const instrument of instruments) {
    const targetId = bindings[instrument.id];
    if (!targetId) continue;
    const target = cloud.find((item) => item.id === targetId);
    if (!target || !compatibleInstrument(instrument, target))
      throw new Error(
        `Для «${instrument.ticker}» выберите тот же CSV и размер пункта в облаке.`,
      );
    targets.set(instrument.id, target);
  }
  const saved = archive.tables.suspendedSimulations as SavedSimulation[];
  for (const item of saved) {
    if (!targets.has(item.instrument.id))
      throw new Error(
        `Для продолжения «${item.instrument.ticker}» сначала загрузите тот же CSV в облако и выберите инструмент.`,
      );
  }
  const characteristicIds = new Map<string, string>();
  archive.tables.tradeCharacteristics = (
    archive.tables.tradeCharacteristics as TradeCharacteristic[]
  ).filter((item) => {
    if (
      !item ||
      typeof item.id !== 'string' ||
      !item.id ||
      typeof item.name !== 'string' ||
      !Array.isArray(item.values) ||
      item.values.some((value) => typeof value !== 'string')
    )
      throw new Error('В архиве некорректная характеристика сделки.');
    const existing = characteristics.find(
      (current) =>
        current.id === item.id ||
        current.name.trim().toLocaleLowerCase() ===
          item.name.trim().toLocaleLowerCase(),
    );
    if (!existing) return true;
    if (
      existing.name.trim().toLocaleLowerCase() !==
        item.name.trim().toLocaleLowerCase() ||
      existing.values.length !== item.values.length ||
      item.values.some((value) => !existing.values.includes(value))
    )
      throw new Error(
        `Характеристика «${item.name}» отличается от облачной. Переименуйте её перед импортом.`,
      );
    characteristicIds.set(item.id, existing.id);
    return false;
  });
  function remapTrade(trade: ClosedTrade): void {
    const target = targets.get(trade.instrumentId);
    if (target) trade.instrumentId = target.id;
    if (trade.characteristics) {
      const values: Record<string, string> = Object.create(null);
      for (const [id, value] of Object.entries(trade.characteristics)) {
        const key = characteristicIds.get(id) ?? id;
        if (Object.hasOwn(values, key) && values[key] !== value)
          throw new Error(
            'В архиве конфликтуют значения характеристик сделки.',
          );
        values[key] = value;
      }
      trade.characteristics = values;
    }
  }
  const sessions = archive.tables.sessions as TradingSession[];
  for (const session of sessions) {
    const target = targets.get(session.instrumentId);
    if (target) {
      const original = instruments.find(
        (item) => item.id === session.instrumentId,
      );
      if (session.datasetId !== original?.datasetId)
        throw new Error(
          `Сессия «${session.ticker}» использовала другой CSV, которого нет в архиве.`,
        );
      session.instrumentId = target.id;
      session.datasetId = target.datasetId;
    }
  }
  for (const trade of archive.tables.trades as ClosedTrade[]) remapTrade(trade);
  for (const review of archive.tables
    .pendingTradeReviews as PendingTradeReview[])
    remapTrade(review.trade);
  for (const item of saved) {
    const sourceId = item.instrument.id;
    const target = targets.get(item.instrument.id);
    if (!target) throw new Error('Не выбран инструмент сохранённой симуляции.');
    if (
      !item.trading?.snapshot ||
      !Array.isArray(item.trading.snapshot.orders) ||
      (item.trading.snapshot.pendingTradeReviews !== undefined &&
        !Array.isArray(item.trading.snapshot.pendingTradeReviews))
    )
      throw new Error('В архиве некорректное состояние сохранённой симуляции.');
    item.instrument = { ...target };
    for (const order of item.trading.snapshot.orders) {
      if (order.instrumentId !== sourceId)
        throw new Error(
          'Ордер сохранённой симуляции относится к другому инструменту.',
        );
      order.instrumentId = target.id;
    }
    for (const review of item.trading.snapshot.pendingTradeReviews ?? []) {
      if (review.trade.instrumentId !== sourceId)
        throw new Error('Ожидающая сделка относится к другому инструменту.');
      remapTrade(review.trade);
    }
  }
  if (archive.preferences?.pointValues) {
    const values: Record<string, string> = Object.create(null);
    for (const [id, value] of Object.entries(archive.preferences.pointValues)) {
      const key = targets.get(id)?.id ?? id;
      if (Object.hasOwn(values, key) && values[key] !== value)
        throw new Error(
          'Для одного облачного инструмента указаны разные цены пункта.',
        );
      values[key] = value;
    }
    archive.preferences.pointValues = values;
  }
  archive.instruments = instruments.map((item) => targets.get(item.id) ?? item);
  return archive;
}
