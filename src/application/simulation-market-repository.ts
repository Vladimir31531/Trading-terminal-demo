import type { MarketRepository } from './market-repository';

export interface SimulationDrawingPersistence {
  load(): Promise<string | undefined>;
  save(json: string): Promise<void>;
}

/** Keep drawings isolated by session, with optional durable storage. */
export function withSimulationDrawings(
  repository: MarketRepository,
  initialDrawings?: string,
  persistence?: SimulationDrawingPersistence,
): MarketRepository {
  let drawings = initialDrawings;
  let changed = false;
  let loading: Promise<void> | undefined;
  return {
    ...repository,
    async loadDrawings() {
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
      return drawings;
    },
    async saveDrawings(_instrumentId, json) {
      drawings = json;
      changed = true;
      await persistence?.save(json);
    },
  };
}
