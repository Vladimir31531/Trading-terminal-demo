import { Download, LoaderCircle } from 'lucide-react';
import { useRef, useState } from 'react';
import { exportHistory } from '../application/export-history';
import { saveLocalBackup } from '../infrastructure/market-repository';
import { Button } from './ui/button';

export function HistoryExportButton({
  prepareExport,
  onBusyChange,
  disabled,
}: {
  prepareExport(): Promise<boolean>;
  onBusyChange(busy: boolean): void;
  disabled?: boolean;
}) {
  const [busy, setBusy] = useState(false);
  const [status, setStatus] = useState<string>();
  const exporting = useRef(false);
  async function exportBackup() {
    if (exporting.current) return;
    exporting.current = true;
    setBusy(true);
    onBusyChange(true);
    setStatus(undefined);
    try {
      const { exportLegacy } = await import('../infrastructure/legacy-export');
      const path = await exportHistory({
        prepare: prepareExport,
        createArchive: exportLegacy,
        saveArchive: saveLocalBackup,
      });
      setStatus(`Копия сохранена: ${path}. Исходные данные сохранены.`);
    } catch (cause) {
      setStatus(
        cause instanceof Error
          ? cause.message
          : 'Не удалось сохранить резервную копию.',
      );
    } finally {
      exporting.current = false;
      setBusy(false);
      onBusyChange(false);
    }
  }
  return (
    <div className="mx-3 mb-3 grid min-w-0 gap-2 text-xs">
      <Button
        size="sm"
        variant="outline"
        disabled={disabled || busy}
        onClick={() => void exportBackup()}
      >
        {busy ? (
          <LoaderCircle size={14} className="animate-spin" />
        ) : (
          <Download size={14} />
        )}
        Экспорт истории
      </Button>
      {status && (
        <p role="status" className="break-words">
          {status}
        </p>
      )}
    </div>
  );
}
