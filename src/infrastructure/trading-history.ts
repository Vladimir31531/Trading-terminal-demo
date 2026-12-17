import type {
  SavedSimulation,
  SavedSimulationSummary,
  SessionRecovery,
} from '../domain/saved-simulation';
import type { TradeCharacteristic } from '../domain/trade-characteristics';
import type {
  BalanceHistoryEntry,
  ClosedTrade,
  PendingTradeReview,
  TradePhoto,
  TradeReviewDetails,
  TradingSession,
  TradingSessionSummary,
} from '../domain/trading';
import { apiRequest, getJson, isCloudMode, postJson } from './cloud-api';

type LegacyHistory = typeof import('./legacy-trading-history').tradingHistory;
type Resource =
  | 'sessions'
  | 'reviews'
  | 'characteristics'
  | 'checkpoints'
  | 'trades'
  | 'balance';
const POLL_INTERVAL_MS = 15_000;
const PHOTO_PART_BYTES = 750 * 1024;
const observers = new Map<string, CloudObserver>();
const sessionDrawingWrites = new Map<string, Promise<void>>();

function localHistory(): Promise<LegacyHistory> {
  return import('./legacy-trading-history').then(
    (module) => module.tradingHistory,
  );
}

function watchLocal(
  start: (history: LegacyHistory) => () => void,
  onError: (cause: unknown) => void,
): () => void {
  let stopped = false;
  let unsubscribe: (() => void) | undefined;
  void localHistory()
    .then((history) => {
      if (!stopped) unsubscribe = start(history);
    })
    .catch((cause: unknown) => {
      if (!stopped) onError(cause);
    });
  return () => {
    stopped = true;
    unsubscribe?.();
  };
}

interface ObserverListener {
  onChange: (items: unknown[]) => void;
  onError: (cause: unknown) => void;
}

class CloudObserver {
  readonly listeners = new Set<ObserverListener>();
  private controller?: AbortController;
  private timer?: ReturnType<typeof setTimeout>;
  private running = false;
  private dirty = false;
  private items?: unknown[];
  private serialized?: string;

  constructor(private readonly path: string) {
    if (typeof document !== 'undefined')
      document.addEventListener('visibilitychange', this.visible);
  }

  private readonly visible = () => {
    if (!document.hidden) this.refresh();
  };

  refresh = (): void => {
    this.dirty = true;
    if (
      this.running ||
      !this.listeners.size ||
      (typeof document !== 'undefined' && document.hidden)
    )
      return;
    clearTimeout(this.timer);
    void this.load();
  };

  private async load(): Promise<void> {
    this.running = true;
    const controller = new AbortController();
    this.controller = controller;
    try {
      do {
        this.dirty = false;
        const items: unknown[] = [];
        let cursor: string | undefined;
        do {
          const response = await apiRequest(
            `${this.path}${cursor === undefined ? '' : `&cursor=${encodeURIComponent(cursor)}`}`,
            { signal: controller.signal },
          );
          const page = (await response.json()) as {
            items: unknown[];
            nextCursor?: string;
          };
          items.push(...page.items);
          if (page.nextCursor === cursor && cursor !== undefined)
            throw new Error('Сервер повторил страницу истории.');
          cursor = page.nextCursor;
        } while (cursor !== undefined);
        if (!this.dirty && !controller.signal.aborted) {
          const serialized = JSON.stringify(items);
          this.items = items;
          if (serialized !== this.serialized) {
            this.serialized = serialized;
            for (const listener of this.listeners) listener.onChange(items);
          }
        }
      } while (this.dirty && !controller.signal.aborted && this.listeners.size);
    } catch (cause) {
      if (!controller.signal.aborted)
        for (const listener of this.listeners) listener.onError(cause);
    } finally {
      this.running = false;
      this.controller = undefined;
      if (this.listeners.size)
        this.timer = setTimeout(this.refresh, POLL_INTERVAL_MS);
    }
  }

  subscribe(listener: ObserverListener): () => void {
    this.listeners.add(listener);
    if (this.items) listener.onChange(this.items);
    else if (!this.running) this.refresh();
    return () => {
      this.listeners.delete(listener);
      if (!this.listeners.size) {
        clearTimeout(this.timer);
        this.controller?.abort();
        if (typeof document !== 'undefined')
          document.removeEventListener('visibilitychange', this.visible);
        observers.delete(this.path);
      }
    };
  }
}

function watchCloud<T>(
  resource: Resource,
  onChange: (items: T[]) => void,
  onError: (cause: unknown) => void,
  sessionId?: string,
): () => void {
  const query = new URLSearchParams({ resource });
  if (sessionId) query.set('sessionId', sessionId);
  const path = `/api/history?${query}`;
  let observer = observers.get(path);
  if (!observer) {
    observer = new CloudObserver(path);
    observers.set(path, observer);
  }
  return observer.subscribe({
    onChange: (items) => onChange(items as T[]),
    onError,
  });
}

export function invalidateCloudHistory(): void {
  for (const observer of observers.values()) observer.refresh();
}

async function mutate<T = void>(
  action: string,
  ...args: unknown[]
): Promise<T> {
  const result = await postJson<T>('/api/history', { action, args });
  invalidateCloudHistory();
  return result;
}

/** Files stay binary and are uploaded in requests smaller than the function limit. */
export async function uploadCloudPhoto(
  tradeId: string,
  photo: TradePhoto,
  draftUploadId?: string,
): Promise<TradePhoto> {
  if (!photo.blob) return photo;
  const blob = photo.blob;
  if (!blob.size) throw new Error('Файл фото пуст.');
  const parts = Math.ceil(blob.size / PHOTO_PART_BYTES);
  const uploadId = draftUploadId ?? crypto.randomUUID();
  const path = `/api/history/photos/${encodeURIComponent(tradeId)}`;
  for (let part = 0; part < parts; part++) {
    const query = new URLSearchParams({
      part: String(part),
      parts: String(parts),
      name: photo.name,
      type: blob.type || 'image/png',
      uploadId,
    });
    if (draftUploadId) query.set('draft', '1');
    await apiRequest(`${path}?${query}`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/octet-stream' },
      body: blob.slice(part * PHOTO_PART_BYTES, (part + 1) * PHOTO_PART_BYTES),
    });
  }
  return { name: photo.name, url: path };
}

export const tradingHistory = {
  async loadSessionDrawings(sessionId: string): Promise<string | undefined> {
    await sessionDrawingWrites.get(sessionId);
    if (!isCloudMode())
      return (await localHistory()).loadSessionDrawings(sessionId);
    return (
      await getJson<{ json?: string }>(
        `/api/history?resource=drawings&id=${encodeURIComponent(sessionId)}`,
      )
    ).json;
  },
  saveSessionDrawings(sessionId: string, json: string): Promise<void> {
    const cloud = isCloudMode();
    const previous = sessionDrawingWrites.get(sessionId);
    // As with instrument drawings, a failed save must not block later edits.
    const write = (
      previous ? previous.catch(() => undefined) : Promise.resolve()
    ).then(async () => {
      if (!cloud)
        return (await localHistory()).saveSessionDrawings(sessionId, json);
      // Drawings do not change watched trading history or account balances.
      await postJson('/api/history', {
        action: 'saveSessionDrawings',
        args: [sessionId, json],
      });
    });
    sessionDrawingWrites.set(sessionId, write);
    const clear = () => {
      if (sessionDrawingWrites.get(sessionId) === write)
        sessionDrawingWrites.delete(sessionId);
    };
    void write.then(clear, clear);
    return write;
  },
  watchCharacteristics(
    onChange: (items: TradeCharacteristic[]) => void,
    onError: (cause: unknown) => void,
  ): () => void {
    return isCloudMode()
      ? watchCloud('characteristics', onChange, onError)
      : watchLocal(
          (history) => history.watchCharacteristics(onChange, onError),
          onError,
        );
  },
  async saveCharacteristic(value: TradeCharacteristic): Promise<void> {
    if (!isCloudMode()) return (await localHistory()).saveCharacteristic(value);
    await mutate('saveCharacteristic', value);
  },
  async deleteCharacteristic(id: string): Promise<void> {
    if (!isCloudMode()) return (await localHistory()).deleteCharacteristic(id);
    await mutate('deleteCharacteristic', id);
  },
  async stageClosedTrade(value: PendingTradeReview): Promise<void> {
    if (!isCloudMode()) return (await localHistory()).stageClosedTrade(value);
    await mutate('stageClosedTrade', value);
  },
  watchPendingTradeReviews(
    onChange: (items: PendingTradeReview[]) => void,
    onError: (cause: unknown) => void,
  ): () => void {
    return isCloudMode()
      ? watchCloud('reviews', onChange, onError)
      : watchLocal(
          (history) => history.watchPendingTradeReviews(onChange, onError),
          onError,
        );
  },
  async startSession(value: TradingSession): Promise<void> {
    if (!isCloudMode()) return (await localHistory()).startSession(value);
    await mutate('startSession', value);
  },
  async finishSession(id: string, endedAt: number): Promise<void> {
    if (!isCloudMode())
      return (await localHistory()).finishSession(id, endedAt);
    await mutate('finishSession', id, endedAt);
  },
  async saveSimulation(value: SavedSimulation): Promise<void> {
    if (!isCloudMode()) return (await localHistory()).saveSimulation(value);
    await mutate('saveSimulation', value);
  },
  async getSavedSimulation(id: string): Promise<SavedSimulation | undefined> {
    await sessionDrawingWrites.get(id);
    if (!isCloudMode()) return (await localHistory()).getSavedSimulation(id);
    return (
      (await getJson<SavedSimulation | null>(
        `/api/history?resource=checkpoint&id=${encodeURIComponent(id)}`,
      )) ?? undefined
    );
  },
  watchSavedSimulations(
    onChange: (items: SavedSimulationSummary[]) => void,
    onError: (cause: unknown) => void,
  ): () => void {
    return isCloudMode()
      ? watchCloud('checkpoints', onChange, onError)
      : watchLocal(
          (history) => history.watchSavedSimulations(onChange, onError),
          onError,
        );
  },
  async claimSavedSimulation(id: string, savedAt: number): Promise<void> {
    if (!isCloudMode())
      return (await localHistory()).claimSavedSimulation(id, savedAt);
    await mutate('claimSavedSimulation', id, savedAt);
  },
  async previewRecovery(sessionId: string): Promise<SessionRecovery> {
    if (!isCloudMode())
      throw new Error(
        'Восстановление по истории доступно в облачном терминале.',
      );
    return getJson<SessionRecovery>(
      `/api/history?resource=recovery&id=${encodeURIComponent(sessionId)}`,
    );
  },
  async recoverSession(
    sessionId: string,
    preview: SessionRecovery,
  ): Promise<SessionRecovery> {
    if (!isCloudMode())
      throw new Error(
        'Восстановление по истории доступно в облачном терминале.',
      );
    return mutate<SessionRecovery>('recoverSession', sessionId, {
      time: preview.saved.replay.time,
      balance: preview.saved.trading.snapshot.balance,
      tradeCount: preview.tradeCount,
    });
  },
  async saveClosedTrade(
    value: ClosedTrade,
    entry: BalanceHistoryEntry,
  ): Promise<void> {
    if (!isCloudMode())
      return (await localHistory()).saveClosedTrade(value, entry);
    const trade = value.photo
      ? { ...value, photo: await uploadCloudPhoto(value.id, value.photo) }
      : value;
    await mutate('saveClosedTrade', trade, entry);
  },
  async updateClosedTradeReview(
    sessionId: string,
    tradeId: string,
    selections: Record<string, string>,
    details: TradeReviewDetails,
  ): Promise<void> {
    if (!isCloudMode())
      return (await localHistory()).updateClosedTradeReview(
        sessionId,
        tradeId,
        selections,
        details,
      );
    const draftUploadId = details.photo?.blob ? crypto.randomUUID() : undefined;
    try {
      if (draftUploadId && details.photo)
        await uploadCloudPhoto(tradeId, details.photo, draftUploadId);
      await mutate('updateClosedTradeReview', sessionId, tradeId, selections, {
        hesitated: details.hesitated,
        comment: details.comment ?? '',
        photo: draftUploadId
          ? { mode: 'replace', uploadId: draftUploadId }
          : { mode: details.photo ? 'keep' : 'remove' },
      });
    } catch (cause) {
      if (draftUploadId) {
        const query = new URLSearchParams({
          draft: '1',
          uploadId: draftUploadId,
        });
        try {
          await apiRequest(
            `/api/history/photos/${encodeURIComponent(tradeId)}?${query}`,
            {
              method: 'DELETE',
            },
          );
        } catch (cleanupError) {
          console.warn(
            'Не удалось удалить временную загрузку фото.',
            cleanupError instanceof Error ? cleanupError.name : 'UnknownError',
          );
        }
      }
      throw cause;
    }
  },
  async deleteClosedTrade(
    sessionId: string,
    tradeId: string,
  ): Promise<ClosedTrade | undefined> {
    if (!isCloudMode())
      return (await localHistory()).deleteClosedTrade(sessionId, tradeId);
    return (
      (await mutate<ClosedTrade | null>(
        'deleteClosedTrade',
        sessionId,
        tradeId,
      )) ?? undefined
    );
  },
  watchSessions(
    onChange: (items: TradingSessionSummary[]) => void,
    onError: (cause: unknown) => void,
  ): () => void {
    return isCloudMode()
      ? watchCloud('sessions', onChange, onError)
      : watchLocal(
          (history) => history.watchSessions(onChange, onError),
          onError,
        );
  },
  async getSession(id: string): Promise<TradingSession | undefined> {
    if (!isCloudMode()) return (await localHistory()).getSession(id);
    return (
      (await getJson<TradingSession | null>(
        `/api/history?resource=session&id=${encodeURIComponent(id)}`,
      )) ?? undefined
    );
  },
  watchTrades(
    sessionId: string,
    onChange: (items: ClosedTrade[]) => void,
    onError: (cause: unknown) => void,
  ): () => void {
    return isCloudMode()
      ? watchCloud('trades', onChange, onError, sessionId)
      : watchLocal(
          (history) => history.watchTrades(sessionId, onChange, onError),
          onError,
        );
  },
  watchBalanceHistory(
    sessionId: string,
    onChange: (items: BalanceHistoryEntry[]) => void,
    onError: (cause: unknown) => void,
  ): () => void {
    return isCloudMode()
      ? watchCloud('balance', onChange, onError, sessionId)
      : watchLocal(
          (history) =>
            history.watchBalanceHistory(sessionId, onChange, onError),
          onError,
        );
  },
  async deleteSession(id: string): Promise<void> {
    if (!isCloudMode()) return (await localHistory()).deleteSession(id);
    await mutate('deleteSession', id);
  },
};
