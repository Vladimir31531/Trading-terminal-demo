import type { Instrument, Timeframe } from './market';
import type { SimulationCheckpoint, SimulationSettings } from './simulation';
import type { TradingCheckpoint } from './trading';

/** Enough for session lists; the complete checkpoint is fetched only on resume. */
export interface SavedSimulationSummary {
  sessionId: string;
  instrument: Pick<Instrument, 'id' | 'ticker' | 'datasetId'>;
  instruments?: Pick<Instrument, 'id' | 'ticker' | 'datasetId'>[];
  replay: Pick<SimulationCheckpoint, 'time'>;
  savedAt: number;
}

/** State needed to continue the same trading session after reopening the app. */
export interface SavedSimulation {
  sessionId: string;
  instrument: Instrument;
  /** Shared-clock sessions keep the original instrument first, regardless of the visible chart. */
  instruments?: Instrument[];
  settings: SimulationSettings;
  replay: SimulationCheckpoint;
  trading: TradingCheckpoint;
  timeframe: Timeframe;
  tradeVolume: string;
  /** Per-instrument defaults. Older snapshots only have the active chart's tradeVolume. */
  tradeVolumes?: Record<string, string>;
  drawings?: string;
  savedAt: number;
}

/** An existing checkpoint, or an explicit flat recovery from persisted history. */
export interface SessionRecovery {
  saved: SavedSimulation;
  source: 'history' | 'checkpoint';
  tradeCount: number;
}
