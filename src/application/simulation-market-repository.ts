import type { MarketRepository } from './market-repository';

export interface SimulationDrawingPersistence {
  load(): Promise<string | undefined>;
  save(json: string): Promise<void>;
}

interface ChartDrawings {
  instrumentId: string;
  drawings: unknown[];
}

/** Keep drawings isolated by session, with optional durable storage. */
export function withSimulationDrawings(
  repository: MarketRepository,
  initialDrawings?: string,
  persistence?: SimulationDrawingPersistence,
  separateInstruments = false,
): MarketRepository & { exportSessionDrawings(): string | undefined } {
  let drawings = initialDrawings;
  let changed = false;
  let loading: Promise<void> | undefined;
  function charts(): ChartDrawings[] {
    return drawings ? JSON.parse(drawings) : [];
  }
  return {
    ...repository,
    exportSessionDrawings: () => drawings,
    async loadDrawings(instrumentId) {
      if (persistence) {
        loading ??= persistence
          .load()
          .then((saved) => {
            if (!changed) drawings = saved ?? drawings;
          })
          .catch((cause: unknown) => {
            loading = undefined;
            throw cause;
          });
        await loading;
      }
      if (!separateInstruments) return drawings;
      const chart = charts().find((item) => item.instrumentId === instrumentId);
      return chart && JSON.stringify(chart.drawings);
    },
    async saveDrawings(instrumentId, json) {
      if (separateInstruments) {
        const others = charts().filter(
          (item) => item.instrumentId !== instrumentId,
        );
        drawings = JSON.stringify([
          ...others,
          { instrumentId, drawings: JSON.parse(json) },
        ]);
      } else drawings = json;
      changed = true;
      await persistence?.save(drawings);
    },
  };
}
