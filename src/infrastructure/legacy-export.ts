import type { Instrument } from '../domain/market';
import type { SavedSimulation } from '../domain/saved-simulation';
import type { TradeCharacteristic } from '../domain/trade-characteristics';
import type {
  BalanceHistoryEntry,
  ClosedTrade,
  PendingTradeReview,
  TradingSession,
} from '../domain/trading';
import { marketRepository } from './market-repository';
import { tradingHistoryDatabase as database } from './trading-history';

const tables = [
  'tradeCharacteristics',
  'sessions',
  'trades',
  'balanceHistory',
  'pendingTradeReviews',
  'suspendedSimulations',
] as const;

export interface LegacyRecords {
  tradeCharacteristics: TradeCharacteristic[];
  sessions: TradingSession[];
  trades: ClosedTrade[];
  balanceHistory: BalanceHistoryEntry[];
  pendingTradeReviews: PendingTradeReview[];
  suspendedSimulations: SavedSimulation[];
}

interface ArchivedPhoto {
  tradeId: string;
  name: string;
  type: string;
  base64: string;
}
interface ArchivedTrade extends Omit<ClosedTrade, 'photo'> {
  photo?: { name: string; url: string };
}
export interface LegacyPreferences {
  timeZone?: string;
  pointValues: Record<string, string>;
}

function encodedPhoto(bytes: Uint8Array): string {
  const pieces: string[] = [];
  for (let offset = 0; offset < bytes.length; offset += 32768)
    pieces.push(String.fromCharCode(...bytes.subarray(offset, offset + 32768)));
  return btoa(pieces.join(''));
}

/** The cloud version-1 archive, without mutating the IndexedDB records or Blobs. */
export async function createLegacyArchive(
  records: LegacyRecords,
  instruments: Instrument[],
  preferences: LegacyPreferences,
): Promise<Blob> {
  const photos: ArchivedPhoto[] = [];
  const photoIds = new Set<string>();
  async function archiveTrade(trade: ClosedTrade): Promise<ArchivedTrade> {
    const { photo, ...record } = trade;
    if (!photo) return record;
    if (!photoIds.has(trade.id)) {
      photoIds.add(trade.id);
      photos.push({
        tradeId: trade.id,
        name: photo.name,
        type: photo.blob.type || 'image/png',
        base64: encodedPhoto(new Uint8Array(await photo.blob.arrayBuffer())),
      });
    }
    return {
      ...record,
      photo: {
        name: photo.name,
        url: `/api/history/photos/${encodeURIComponent(trade.id)}`,
      },
    };
  }
  async function archiveReviews(reviews: PendingTradeReview[]) {
    const result = [];
    for (const review of reviews)
      result.push({ ...review, trade: await archiveTrade(review.trade) });
    return result;
  }
  const trades: ArchivedTrade[] = [];
  for (const trade of records.trades) trades.push(await archiveTrade(trade));
  const pendingTradeReviews = await archiveReviews(records.pendingTradeReviews);
  const suspendedSimulations = [];
  for (const saved of records.suspendedSimulations) {
    const pending = saved.trading.snapshot.pendingTradeReviews;
    suspendedSimulations.push(
      pending?.length
        ? {
            ...saved,
            trading: {
              ...saved.trading,
              snapshot: {
                ...saved.trading.snapshot,
                pendingTradeReviews: await archiveReviews(pending),
              },
            },
          }
        : saved,
    );
  }
  return new Blob(
    [
      JSON.stringify({
        version: 1,
        exportedAt: new Date().toISOString(),
        tables: {
          ...records,
          trades,
          pendingTradeReviews,
          suspendedSimulations,
        },
        preferences,
        instruments,
        photos,
      }),
    ],
    { type: 'application/json' },
  );
}

export async function exportLegacy(): Promise<Blob> {
  const records = (await database.transaction('r', database.tables, async () =>
    Object.fromEntries(
      await Promise.all(
        tables.map(async (name) => [
          name,
          await database.table(name).toArray(),
        ]),
      ),
    ),
  )) as unknown as LegacyRecords;
  const preferences: LegacyPreferences = { pointValues: {} };
  const timeZone = localStorage.getItem('terminal-demo:chart-time-zone');
  if (timeZone) preferences.timeZone = timeZone;
  const prefix = 'terminal-demo:point-value-per-001:';
  for (let index = 0; index < localStorage.length; index++) {
    const key = localStorage.key(index);
    if (!key?.startsWith(prefix)) continue;
    const value = Number(localStorage.getItem(key));
    if (Number.isFinite(value) && value > 0)
      preferences.pointValues[key.slice(prefix.length)] = String(value);
  }
  return createLegacyArchive(
    records,
    await marketRepository.listInstruments(),
    preferences,
  );
}
