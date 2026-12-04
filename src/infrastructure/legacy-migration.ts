import {
  type ArchivedPhoto,
  type LegacyArchive,
  type LegacyTable,
  LEGACY_TABLES as tables,
} from '../domain/history-archive';
import type { SavedSimulation } from '../domain/saved-simulation';
import type { ClosedTrade, PendingTradeReview } from '../domain/trading';
import { apiRequest, isCloudMode, postJson } from './cloud-api';
import { initializeCloudPreferences } from './cloud-preferences';
import { marketRepository } from './market-repository';
import { invalidateCloudHistory, uploadCloudPhoto } from './trading-history';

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
  const preferences: NonNullable<LegacyArchive['preferences']> = {
    pointValues,
  };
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
    (archive.photos !== undefined && !Array.isArray(archive.photos)) ||
    (archive.instruments !== undefined &&
      !Array.isArray(archive.instruments)) ||
    (archive.preferences !== undefined &&
      (!archive.preferences ||
        typeof archive.preferences !== 'object' ||
        Array.isArray(archive.preferences)))
  )
    throw new Error('Файл экспорта повреждён: отсутствуют таблицы истории.');
  return archive;
}

/** Insert-only server batches make repeating an interrupted transfer safe. */
export async function importLegacy(
  file: File,
  onProgress?: (progress: MigrationProgress) => void,
): Promise<void> {
  await importPreparedLegacy(await readLegacyArchive(file), onProgress);
}

export async function readLegacyArchive(file: File): Promise<LegacyArchive> {
  if (file.size > 256 * 1024 * 1024)
    throw new Error('Архив превышает 256 МиБ.');
  let value: unknown;
  try {
    value = JSON.parse(await file.text());
  } catch {
    throw new Error('Файл экспорта не содержит корректный JSON.');
  }
  return readArchive(value);
}

function* historyBatches(archive: LegacyArchive) {
  const maximumBytes = 2 * 1024 * 1024 - 1024;
  const encoder = new TextEncoder();
  for (const table of tables) {
    let records: unknown[] = [];
    let bytes = 0;
    for (const record of archive.tables[table]) {
      const size = encoder.encode(JSON.stringify(record)).length + 1;
      if (size > maximumBytes)
        throw new Error(
          'Одна запись экспорта превышает допустимый размер переноса (2 МиБ).',
        );
      if (records.length >= 200 || bytes + size > maximumBytes) {
        yield { table, records };
        records = [];
        bytes = 0;
      }
      records.push(record);
      bytes += size;
    }
    if (records.length) yield { table, records };
  }
}

function photoBytes(photo: ArchivedPhoto): Uint8Array<ArrayBuffer> {
  if (
    !photo ||
    typeof photo.tradeId !== 'string' ||
    !photo.tradeId ||
    typeof photo.name !== 'string' ||
    !photo.name ||
    typeof photo.type !== 'string' ||
    !/^image\/[a-z0-9.+-]+$/i.test(photo.type) ||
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
  if (!bytes.length) throw new Error('В архиве пустое фото.');
  return bytes;
}

/** All records and photo conflicts are checked before any history is written. */
export async function importPreparedLegacy(
  value: LegacyArchive,
  onProgress?: (progress: MigrationProgress) => void,
): Promise<void> {
  if (!isCloudMode())
    throw new Error(
      'Импорт экспорта выполняется в облачной версии приложения.',
    );
  const archive = readArchive(value);
  if (archive.preferences) {
    const preferences = archive.preferences;
    if (preferences.timeZone !== undefined) {
      if (typeof preferences.timeZone !== 'string')
        throw new Error('В архиве некорректный часовой пояс.');
      try {
        new Intl.DateTimeFormat('en', { timeZone: preferences.timeZone });
      } catch {
        throw new Error('В архиве некорректный часовой пояс.');
      }
    }
    const values = preferences.pointValues;
    if (
      values !== undefined &&
      (!values ||
        typeof values !== 'object' ||
        Array.isArray(values) ||
        Object.entries(values).some(
          ([key, item]) =>
            !key ||
            typeof item !== 'string' ||
            !Number.isFinite(Number(item)) ||
            Number(item) <= 0,
        ))
    )
      throw new Error('В архиве некорректные цены пункта.');
  }
  const total =
    tables.reduce((sum, name) => sum + archive.tables[name].length, 0) +
    (archive.photos?.length ?? 0);
  let completed = 0;
  onProgress?.({ phase: 'Проверка истории', completed: 0, total });
  for (const batch of historyBatches(archive)) {
    const result = await postJson<{
      conflicts: { id: string; reason: string }[];
    }>('/api/history', {
      action: 'checkLegacy',
      args: [batch],
    });
    if (!result || !Array.isArray(result.conflicts))
      throw new Error(
        'Сервер не подтвердил проверку архива. Обновите облачное приложение.',
      );
    const conflict = result.conflicts[0];
    if (conflict)
      throw new Error(
        `Импорт остановлен: ${conflict.reason} (${conflict.id}). Существующие данные сохранены.`,
      );
  }
  const pendingPhotos: ArchivedPhoto[] = [];
  const photoIds = new Set<string>();
  for (const photo of archive.photos ?? []) {
    const bytes = photoBytes(photo);
    if (photoIds.has(photo.tradeId))
      throw new Error('В архиве повторяется фото одной сделки.');
    photoIds.add(photo.tradeId);
    const existing = await apiRequest(
      `/api/history/photos/${encodeURIComponent(photo.tradeId)}`,
      {},
      [404],
    );
    if (existing.status === 404) {
      await existing.body?.cancel();
      pendingPhotos.push(photo);
    } else {
      const stored = new Uint8Array(await existing.arrayBuffer());
      if (
        existing.headers.get('content-type')?.split(';')[0] !== photo.type ||
        stored.length !== bytes.length ||
        stored.some((byte, index) => byte !== bytes[index])
      )
        throw new Error(
          `Фото сделки ${photo.tradeId} отличается от облачного. Импорт остановлен до записи.`,
        );
    }
  }
  for (const batch of historyBatches(archive)) {
    await postJson('/api/history', { action: 'importLegacy', args: [batch] });
    completed += batch.records.length;
    onProgress?.({ phase: 'Перенос истории', completed, total });
  }
  for (const photo of pendingPhotos) {
    const bytes = photoBytes(photo);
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
