import { describe, expect, mock, test } from 'bun:test';
import type { MarketRepository } from '../src/application/market-repository';
import { withSimulationDrawings } from '../src/application/simulation-market-repository';

const historicalDrawings = '[{"id":"historical-line"}]';
const sessionDrawings = '[{"id":"simulation-rectangle"}]';

function setup() {
  const loadDrawings = mock(async () => historicalDrawings);
  const saveDrawings = mock(async (_instrumentId: string, _json: string) => {});
  const loadCandles = mock(async () => ({
    candles: [],
    hasMore: false,
    hasNewer: false,
  }));
  const repository = {
    loadDrawings,
    saveDrawings,
    loadCandles,
  } as unknown as MarketRepository;
  const session = withSimulationDrawings(repository);
  return {
    session,
    repository,
    loadDrawings,
    saveDrawings,
    loadCandles,
  };
}

describe('simulation drawing storage', () => {
  test('keeps each chart separate across switches, resume and removing one chart’s lines', async () => {
    const { repository } = setup();
    const first = withSimulationDrawings(
      repository,
      undefined,
      undefined,
      true,
    );
    await first.saveDrawings('gold', sessionDrawings);
    expect(await first.loadDrawings('oil')).toBeUndefined();
    await first.saveDrawings('oil', historicalDrawings);
    const resumed = withSimulationDrawings(
      repository,
      first.exportSessionDrawings(),
      undefined,
      true,
    );
    expect(await resumed.loadDrawings('gold')).toBe(sessionDrawings);
    expect(await resumed.loadDrawings('oil')).toBe(historicalDrawings);
    await resumed.saveDrawings('oil', '[]');
    expect(await resumed.loadDrawings('oil')).toBe('[]');
    expect(await resumed.loadDrawings('gold')).toBe(sessionDrawings);
  });

  test('persists edits outside a replay checkpoint and reloads them after reopening the same session', async () => {
    const { repository, loadDrawings, saveDrawings } = setup();
    let stored: string | undefined;
    const persistence = {
      load: mock(async () => stored),
      save: mock(async (json: string) => {
        stored = json;
      }),
    };
    const first = withSimulationDrawings(repository, undefined, persistence);
    await first.loadDrawings('gold');
    await first.saveDrawings('gold', sessionDrawings);
    expect(stored).toBe(sessionDrawings);
    const reopened = withSimulationDrawings(repository, undefined, persistence);
    expect(await reopened.loadDrawings('gold')).toBe(sessionDrawings);
    expect(loadDrawings).not.toHaveBeenCalled();
    expect(saveDrawings).not.toHaveBeenCalled();
  });

  test('loads newer persisted drawings ahead of the old checkpoint seed and propagates write errors', async () => {
    const { repository } = setup();
    const persistence = {
      load: mock(async () => sessionDrawings),
      save: mock(async (_json: string) => {
        throw new Error('Drawing save failed');
      }),
    };
    const restored = withSimulationDrawings(
      repository,
      historicalDrawings,
      persistence,
    );
    expect(await restored.loadDrawings('gold')).toBe(sessionDrawings);
    await expect(restored.saveDrawings('gold', '[]')).rejects.toThrow(
      'Drawing save failed',
    );
  });

  test('a delayed initial load cannot replace a newer local edit', async () => {
    const { repository } = setup();
    let resolveLoad!: (json: string) => void;
    const loaded = new Promise<string>((resolve) => {
      resolveLoad = resolve;
    });
    const current = withSimulationDrawings(repository, undefined, {
      load: () => loaded,
      save: async () => {},
    });
    const initialLoad = current.loadDrawings('gold');
    await current.saveDrawings('gold', sessionDrawings);
    resolveLoad(historicalDrawings);
    expect(await initialLoad).toBe(sessionDrawings);
    expect(await current.loadDrawings('gold')).toBe(sessionDrawings);
  });

  test('allows explicit deletion and retries a failed initial read', async () => {
    const { repository } = setup();
    let reads = 0;
    let stored = sessionDrawings;
    const current = withSimulationDrawings(repository, undefined, {
      load: async () => {
        if (++reads === 1) throw new Error('Read failed');
        return stored;
      },
      save: async (json) => {
        stored = json;
      },
    });
    await expect(current.loadDrawings('gold')).rejects.toThrow('Read failed');
    expect(await current.loadDrawings('gold')).toBe(sessionDrawings);
    await current.saveDrawings('gold', '[]');
    expect(await current.loadDrawings('gold')).toBe('[]');
    expect(stored).toBe('[]');
  });

  test('starts empty and retains drawings for chart reloads without changing instrument drawings', async () => {
    const { session, repository, loadDrawings, saveDrawings } = setup();
    expect(await session.loadDrawings('gold')).toBeUndefined();
    await session.saveDrawings('gold', sessionDrawings);
    expect(await session.loadDrawings('gold')).toBe(sessionDrawings);
    expect(loadDrawings).not.toHaveBeenCalled();
    expect(saveDrawings).not.toHaveBeenCalled();
    expect(await repository.loadDrawings('gold')).toBe(historicalDrawings);
  });

  test('a new session never inherits an old session or its late cleanup save', async () => {
    const { session: first, repository } = setup();
    await first.saveDrawings('gold', sessionDrawings);
    const second = withSimulationDrawings(repository);
    expect(await second.loadDrawings('gold')).toBeUndefined();
    await first.saveDrawings('gold', '[{"id":"late-cleanup"}]');
    expect(await second.loadDrawings('gold')).toBeUndefined();
    await second.saveDrawings('gold', '[{"id":"new-session"}]');
    expect(await second.loadDrawings('gold')).toBe('[{"id":"new-session"}]');
    expect(await repository.loadDrawings('gold')).toBe(historicalDrawings);
  });

  test('restores saved session drawings without loading permanent instrument drawings', async () => {
    const { repository, loadDrawings, saveDrawings } = setup();
    const restored = withSimulationDrawings(repository, sessionDrawings);
    expect(await restored.loadDrawings('gold')).toBe(sessionDrawings);
    expect(loadDrawings).not.toHaveBeenCalled();
    expect(saveDrawings).not.toHaveBeenCalled();
  });

  test('keeps market history requests unchanged', async () => {
    const { session, loadCandles } = setup();
    await session.loadCandles('dataset', '5m', 1000, 800, undefined, 500);
    expect(loadCandles).toHaveBeenCalledWith(
      'dataset',
      '5m',
      1000,
      800,
      undefined,
      500,
    );
  });
});
