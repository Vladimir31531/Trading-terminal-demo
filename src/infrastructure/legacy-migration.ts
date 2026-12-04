import type { Instrument } from '../domain/market';
import type { SavedSimulation } from '../domain/saved-simulation';
import type { ClosedTrade, PendingTradeReview } from '../domain/trading';
import { apiRequest, isCloudMode, postJson } from './cloud-api';
import {
  type CloudPreferences,
  initializeCloudPreferences,
} from './cloud-preferences';
import { marketRepository } from './market-repository';
import { invalidateCloudHistory, uploadCloudPhoto } from './trading-history';

const tables = [
  'tradeCharacteristics',
  'sessions',
  'trades',
  'balanceHistory',
  'pendingTradeReviews',
  'suspendedSimulations',
] as const;
type LegacyTable = (typeof tables)[number];
interface ArchivedPhoto {
  tradeId: string;
  name: string;
  type: string;
  base64: string;
}
interface LegacyArchive {
  version: 1;
  exportedAt: string;
  tables: Record<LegacyTable, unknown[]>;
  preferences?: CloudPreferences;
  instruments?: Instrument[];
  photos?: ArchivedPhoto[];
}

export interface MigrationProgress {
  phase: string;
  completed: number;
  total: number;
}

function encodedPhoto(bytes: Uint8Array): string {
  const pieces: string[] = [];
  for (let offset = 0; offset < bytes.length; offset += 32768)
    pieces.push(String.fromCharCode(...bytes.subarray(offset, offset + 32768)));
  return btoa(pieces.join(''));
}

/** Runs on the old localhost origin and never clears or writes its IndexedDB. */
export async function exportLegacy(): Promise<Blob> {
  if (isCloudMode())
    throw new Error(
      'Экспорт старых данных нужно открыть в локальной версии приложения.',
    );
  const { legacyTradingDatabase: database } = await import(
    './legacy-trading-history'
  );
  const records = (await database.transaction('r', database.tables, async () =>
    Object.fromEntries(
      await Promise.all(
        tables.map(async (name) => [
          name,
          await database.table(name).toArray(),
        ]),
      ),
    ),
  )) as Record<LegacyTable, unknown[]>;
  const photos: ArchivedPhoto[] = [];
  const photoIds = new Set<string>();
  async function archiveTrade(trade: ClosedTrade): Promise<ClosedTrade> {
    const photo = trade.photo;
    if (!photo?.blob) return trade;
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
      ...trade,
      photo: {
        name: photo.name,
        url: `/api/history/photos/${encodeURIComponent(trade.id)}`,
      },
    };
  }
  const trades: ClosedTrade[] = [];
  for (const trade of records.trades as ClosedTrade[])
    trades.push(await archiveTrade(trade));
  records.trades = trades;
  async function archiveReviews(
    reviews: PendingTradeReview[],
  ): Promise<PendingTradeReview[]> {
    const result: PendingTradeReview[] = [];
    for (const review of reviews)
      result.push({ ...review, trade: await archiveTrade(review.trade) });
    return result;
  }
  records.pendingTradeReviews = await archiveReviews(
    records.pendingTradeReviews as PendingTradeReview[],
  );
  for (const saved of records.suspendedSimulations as SavedSimulation[]) {
    const pending = saved.trading.snapshot.pendingTradeReviews;
    if (pending?.length)
      saved.trading.snapshot.pendingTradeReviews =
        await archiveReviews(pending);
  }
  const pointValues: Record<string, string> = {};
  const preferences: CloudPreferences = { pointValues };
  const timeZone = localStorage.getItem('terminal-demo:chart-time-zone');
  if (timeZone) preferences.timeZone = timeZone;
  const prefix = 'terminal-demo:point-value-per-001:';
  for (let index = 0; index < localStorage.length; index++) {
    const key = localStorage.key(index);
    if (!key?.startsWith(prefix)) continue;
    const value = Number(localStorage.getItem(key));
    if (Number.isFinite(value) && value > 0)
      pointValues[key.slice(prefix.length)] = String(value);
  }
  const archive: LegacyArchive = {
    version: 1,
    exportedAt: new Date().toISOString(),
    tables: records,
    preferences,
    instruments: await marketRepository.listInstruments(),
    photos,
  };
  return new Blob([JSON.stringify(archive)], { type: 'application/json' });
}

function readArchive(value: unknown): LegacyArchive {
  if (
    !value ||
    typeof value !== 'object' ||
    !('version' in value) ||
    value.version !== 1 ||
    !('tables' in value) ||
    !value.tables ||
    typeof value.tables !== 'object'
  )
    throw new Error('Выберите файл экспорта Terminal версии 1.');
  const archive = value as LegacyArchive;
  if (
    tables.some((name) => !Array.isArray(archive.tables[name])) ||
    (archive.photos !== undefined && !Array.isArray(archive.photos))
  )
    throw new Error('Файл экспорта повреждён: отсутствуют таблицы истории.');
  return archive;
}

/** Insert-only server batches make repeating an interrupted transfer safe. */
export async function importLegacy(
  file: File,
  onProgress?: (progress: MigrationProgress) => void,
): Promise<void> {
  if (!isCloudMode())
    throw new Error(
      'Импорт экспорта выполняется в облачной версии приложения.',
    );
  let value: unknown;
  try {
    value = JSON.parse(await file.text());
  } catch {
    throw new Error('Файл экспорта не содержит корректный JSON.');
  }
  const archive = readArchive(value);
  const total =
    tables.reduce((sum, name) => sum + archive.tables[name].length, 0) +
    (archive.photos?.length ?? 0);
  let completed = 0;
  const encoder = new TextEncoder();
  for (const table of tables) {
    let batch: unknown[] = [];
    let bytes = 0;
    const send = async () => {
      if (!batch.length) return;
      await postJson('/api/history', {
        action: 'importLegacy',
        args: [{ table, records: batch }],
      });
      completed += batch.length;
      onProgress?.({ phase: 'Перенос истории', completed, total });
      batch = [];
      bytes = 0;
    };
    for (const record of archive.tables[table]) {
      const size = encoder.encode(JSON.stringify(record)).length;
      if (size > 2 * 1024 * 1024)
        throw new Error(
          'Одна запись экспорта превышает допустимый размер переноса (2 МиБ).',
        );
      if (batch.length >= 200 || bytes + size > 2 * 1024 * 1024) await send();
      batch.push(record);
      bytes += size;
    }
    await send();
  }
  for (const photo of archive.photos ?? []) {
    if (
      !photo ||
      typeof photo.tradeId !== 'string' ||
      typeof photo.name !== 'string' ||
      typeof photo.type !== 'string' ||
      typeof photo.base64 !== 'string'
    )
      throw new Error('Файл экспорта содержит некорректное фото.');
    let bytes: Uint8Array<ArrayBuffer>;
    try {
      bytes = Uint8Array.from(atob(photo.base64), (character) =>
        character.charCodeAt(0),
      );
    } catch {
      throw new Error('Не удалось прочитать фото из экспорта.');
    }
    await uploadCloudPhoto(photo.tradeId, {
      name: photo.name,
      blob: new Blob([bytes], { type: photo.type }),
    });
    completed++;
    onProgress?.({ phase: 'Перенос фото', completed, total });
  }
  if (archive.preferences) {
    await apiRequest('/api/preferences', {
      method: 'PUT',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(archive.preferences),
    });
    await initializeCloudPreferences();
  }
  invalidateCloudHistory();
  onProgress?.({ phase: 'Готово', completed: total, total });
}
