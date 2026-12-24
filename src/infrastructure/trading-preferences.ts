import type { SavedSimulation } from '../domain/saved-simulation';
import { isCloudMode } from './cloud-api';
import { getCloudPreferences, saveCloudPreferences } from './cloud-preferences';

const keyPrefix = {
  pointValues: 'terminal-demo:point-value-per-001:',
  tradeVolumes: 'terminal-demo:trade-volume:',
};
type Preference = keyof typeof keyPrefix;
export interface TradeInputs {
  volume: string;
  pointValue: string;
}

function positive(input: unknown): string | undefined {
  const value = Number(input);
  return Number.isFinite(value) && value > 0 ? String(value) : undefined;
}

function readValue(
  field: Preference,
  instrumentId: string,
  storage?: Pick<Storage, 'getItem'>,
) {
  try {
    const saved =
      !storage && isCloudMode()
        ? getCloudPreferences()[field]?.[instrumentId]
        : (storage ?? localStorage).getItem(keyPrefix[field] + instrumentId);
    return positive(saved);
  } catch (cause) {
    console.warn('Не удалось загрузить настройки инструмента.', cause);
    return undefined;
  }
}

export function loadPointValue(
  instrumentId: string,
  storage?: Pick<Storage, 'getItem'>,
  fallback?: number,
): string {
  return (
    readValue('pointValues', instrumentId, storage) ?? positive(fallback) ?? '1'
  );
}

/** A checkpoint is a fallback, never an update to the instrument preferences. */
export function loadTradeInputs(
  instrumentId: string,
  saved?: Pick<
    SavedSimulation,
    'instrument' | 'trading' | 'tradeVolumes' | 'tradeVolume'
  >,
  storage?: Pick<Storage, 'getItem'>,
): TradeInputs {
  const activeId =
    saved?.trading.snapshot.activeInstrumentId ?? saved?.instrument.id;
  const active = instrumentId === activeId;
  const volume =
    saved?.tradeVolumes?.[instrumentId] ??
    (active ? saved?.tradeVolume : undefined);
  const price =
    saved?.trading.pointValues?.[instrumentId] ??
    (active ? saved?.trading.pointValuePer001 : undefined);
  return {
    volume:
      readValue('tradeVolumes', instrumentId, storage) ??
      positive(volume) ??
      '0.01',
    pointValue: loadPointValue(instrumentId, storage, price),
  };
}

function saveValue(
  field: Preference,
  instrumentId: string,
  draft: string,
  storage?: Pick<Storage, 'setItem'>,
): void | Promise<void> {
  const value = positive(draft);
  if (value === undefined) return;
  if (!storage && isCloudMode())
    return saveCloudPreferences({
      [field]: { [instrumentId]: value },
    });
  try {
    (storage ?? localStorage).setItem(keyPrefix[field] + instrumentId, value);
  } catch {
    throw new Error(
      field === 'pointValues'
        ? 'Не удалось сохранить цену пункта в браузере.'
        : 'Не удалось сохранить лот в браузере.',
    );
  }
}

export function savePointValue(
  instrumentId: string,
  draft: string,
  storage?: Pick<Storage, 'setItem'>,
) {
  return saveValue('pointValues', instrumentId, draft, storage);
}

export function saveTradeVolume(
  instrumentId: string,
  draft: string,
  storage?: Pick<Storage, 'setItem'>,
) {
  return saveValue('tradeVolumes', instrumentId, draft, storage);
}
