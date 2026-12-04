import type { Instrument } from './market';

export const LEGACY_TABLES = [
  'tradeCharacteristics',
  'sessions',
  'trades',
  'balanceHistory',
  'pendingTradeReviews',
  'suspendedSimulations',
] as const;

export type LegacyTable = (typeof LEGACY_TABLES)[number];
export interface ArchivedPhoto {
  tradeId: string;
  name: string;
  type: string;
  base64: string;
}
export interface LegacyArchive {
  version: 1;
  exportedAt?: string;
  tables: Record<LegacyTable, unknown[]>;
  preferences?: { timeZone?: string; pointValues?: Record<string, string> };
  instruments?: Instrument[];
  photos?: ArchivedPhoto[];
}
