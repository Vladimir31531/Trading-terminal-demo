import { candleStart } from './aggregation';
import type { Candle, Instrument, Timeframe } from './market';

export interface SimulationSettings {
  startTime: number;
  endTime: number;
  speed: number;
  /** First quoted UTC second across the selected instruments, if later than startTime. */
  firstQuoteTime?: number;
}

export type SimulationStatus =
  | 'loading'
  | 'playing'
  | 'paused'
  | 'finished'
  | 'error';

export interface SimulationSnapshot {
  status: SimulationStatus;
  time: number;
  speed: number;
  error?: string;
}

export interface SimulationCheckpoint {
  time: number;
  speed: number;
  delivered: boolean;
  budget: number;
}

export function validateSimulationSpeed(speed: number): void {
  if (!Number.isFinite(speed) || speed <= 0)
    throw new Error('Скорость симуляции должна быть числом больше нуля.');
}

export function validateSimulationSettings(
  settings: SimulationSettings,
  instrument?: Pick<Instrument, 'firstTime' | 'lastTime'>,
): void {
  if (
    !Number.isFinite(settings.startTime) ||
    !Number.isFinite(settings.endTime)
  )
    throw new Error(
      'Укажите корректные дату и время начала и конца симуляции.',
    );
  if (settings.endTime <= settings.startTime)
    throw new Error('Конец симуляции должен быть позже её начала.');
  if (
    settings.firstQuoteTime !== undefined &&
    (!Number.isSafeInteger(settings.firstQuoteTime) ||
      settings.firstQuoteTime < settings.startTime ||
      settings.firstQuoteTime > settings.endTime)
  )
    throw new Error('Время первой котировки вне периода симуляции.');
  if (
    instrument &&
    (settings.startTime < instrument.firstTime ||
      settings.endTime > instrument.lastTime)
  )
    throw new Error('Период симуляции должен находиться в доступной истории.');
  validateSimulationSpeed(settings.speed);
}

export function overlapsSimulation(
  instrument: Pick<Instrument, 'firstTime' | 'lastTime'>,
  period: Pick<SimulationSettings, 'startTime' | 'endTime'>,
): boolean {
  return (
    instrument.firstTime <= period.endTime &&
    instrument.lastTime >= period.startTime
  );
}

export function validateSimulationInstruments(
  settings: SimulationSettings,
  instruments: readonly Instrument[],
): void {
  validateSimulationSettings(settings);
  if (
    !Number.isSafeInteger(settings.startTime) ||
    !Number.isSafeInteger(settings.endTime)
  )
    throw new Error('Укажите период с точностью до секунды.');
  if (!instruments.length) throw new Error('Выберите хотя бы один инструмент.');
  if (
    new Set(instruments.map((item) => item.id)).size !== instruments.length ||
    new Set(instruments.map((item) => item.datasetId)).size !==
      instruments.length
  )
    throw new Error('Инструменты симуляции не должны повторяться.');
  for (const instrument of instruments) {
    if (!overlapsSimulation(instrument, settings))
      throw new Error(
        `У ${instrument.ticker} нет истории в выбранном периоде.`,
      );
  }
}

/** Only seconds already delivered by replay may contribute to the active bar. */
export function aggregateReplayCandle(
  current: Candle | undefined,
  second: Candle,
  timeframe: Timeframe,
): Candle {
  const time = candleStart(second.time, timeframe);
  if (!current || current.time !== time) return { ...second, time };
  return {
    time,
    open: current.open,
    high: Math.max(current.high, second.high),
    low: Math.min(current.low, second.low),
    close: second.close,
  };
}
