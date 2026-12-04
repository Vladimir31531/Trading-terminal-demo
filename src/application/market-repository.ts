import type {
  DirectoryListing,
  HistoryPage,
  ImportInput,
  ImportProgress,
  Instrument,
  Timeframe,
} from '../domain/market';

export interface MarketRepository {
  /** Larger cloud pages hide round-trip latency while keeping replay memory bounded. */
  readonly replayPageSize?: number;
  listSources(
    directoryId?: string,
    signal?: AbortSignal,
  ): Promise<DirectoryListing>;
  listInstruments(): Promise<Instrument[]>;
  importInstrument(
    input: ImportInput,
    onProgress: (progress: ImportProgress) => void,
    signal?: AbortSignal,
  ): Promise<Instrument>;
  updateInstrument(
    id: string,
    ticker: string,
    pointSize: number,
  ): Promise<Instrument>;
  deleteInstrument(id: string): Promise<void>;
  loadCandles(
    datasetId: string,
    timeframe: Timeframe,
    before?: number,
    limit?: number,
    after?: number,
    asOf?: number,
    signal?: AbortSignal,
  ): Promise<HistoryPage>;
  loadSeconds(
    datasetId: string,
    from: number,
    through: number,
    after?: number,
    limit?: number,
    signal?: AbortSignal,
  ): Promise<HistoryPage>;
  loadDrawings(instrumentId: string): Promise<string | undefined>;
  saveDrawings(instrumentId: string, json: string): Promise<void>;
}
