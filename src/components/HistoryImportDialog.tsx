import { LoaderCircle, Upload } from 'lucide-react';
import { type FormEvent, useEffect, useId, useRef, useState } from 'react';
import type { LegacyArchive } from '../domain/history-archive';
import {
  compatibleInstrument,
  defaultInstrumentBindings,
  getArchiveInstruments,
  prepareHistoryImport,
} from '../domain/history-import';
import type { Instrument } from '../domain/market';
import type { TradeCharacteristic } from '../domain/trade-characteristics';
import {
  importPreparedLegacy,
  type MigrationProgress,
  readLegacyArchive,
} from '../infrastructure/legacy-migration';
import { marketRepository } from '../infrastructure/market-repository';
import { tradingHistory } from '../infrastructure/trading-history';
import { Button } from './ui/button';
import { Checkbox } from './ui/checkbox';
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from './ui/dialog';
import { Label } from './ui/label';
import { NativeSelect, NativeSelectOption } from './ui/native-select';

interface Props {
  file: File | null;
  onClose: () => void;
  onImported: () => void;
}

interface ImportData {
  file: File;
  archive: LegacyArchive;
  cloud: Instrument[];
  sources: Instrument[];
}

function errorMessage(cause: unknown, fallback: string): string {
  return cause instanceof Error ? cause.message : fallback;
}

export function HistoryImportDialog({ file, onClose, onImported }: Props) {
  const [loadedData, setData] = useState<ImportData>();
  const data = loadedData?.file === file ? loadedData : undefined;
  const [characteristics, setCharacteristics] =
    useState<TradeCharacteristic[]>();
  const [bindings, setBindings] = useState<Record<string, string>>({});
  const [includePreferences, setIncludePreferences] = useState(false);
  const [loadError, setLoadError] = useState<string>();
  const [characteristicsError, setCharacteristicsError] = useState<string>();
  const [error, setError] = useState<string>();
  const [progress, setProgress] = useState<MigrationProgress>();
  const [busy, setBusy] = useState(false);
  const [revision, setRevision] = useState(0);
  const importing = useRef(false);
  const fieldId = useId();

  // biome-ignore lint/correctness/useExhaustiveDependencies: revision retries archive and cloud loading together.
  useEffect(() => {
    if (!file) return;
    let active = true;
    setData(undefined);
    setCharacteristics(undefined);
    setBindings({});
    setIncludePreferences(false);
    setLoadError(undefined);
    setCharacteristicsError(undefined);
    setError(undefined);
    setProgress(undefined);
    const stop = tradingHistory.watchCharacteristics(
      (items) => {
        if (!active) return;
        setCharacteristics(items);
        setCharacteristicsError(undefined);
      },
      (cause) => {
        if (!active) return;
        setCharacteristicsError(
          errorMessage(cause, 'Не удалось загрузить характеристики сделок.'),
        );
      },
    );
    void Promise.all([
      readLegacyArchive(file),
      marketRepository.listInstruments(),
    ])
      .then(([archive, cloud]) => {
        if (!active) return;
        const sources = getArchiveInstruments(archive);
        setBindings(defaultInstrumentBindings(archive, cloud));
        setData({ file, archive, cloud, sources });
      })
      .catch((cause: unknown) => {
        if (active)
          setLoadError(
            errorMessage(cause, 'Не удалось подготовить архив к импорту.'),
          );
      });
    return () => {
      active = false;
      stop();
    };
  }, [file, revision]);

  async function submit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (!data || !characteristics || importing.current || characteristicsError)
      return;
    importing.current = true;
    setBusy(true);
    setError(undefined);
    setProgress(undefined);
    try {
      const prepared = prepareHistoryImport(
        includePreferences
          ? data.archive
          : { ...data.archive, preferences: undefined },
        data.cloud,
        bindings,
        characteristics,
      );
      await importPreparedLegacy(prepared, setProgress);
      onImported();
      onClose();
    } catch (cause) {
      setError(errorMessage(cause, 'Не удалось импортировать историю.'));
    } finally {
      importing.current = false;
      setBusy(false);
    }
  }

  const loading = !data || !characteristics;
  const preparationError = loadError ?? characteristicsError;

  return (
    <Dialog
      open={file !== null}
      onOpenChange={(open) => {
        if (!open && !importing.current) onClose();
      }}
    >
      <DialogContent
        className="max-h-[calc(100dvh-2rem)] overflow-y-auto"
        showCloseButton={!busy}
        onInteractOutside={(event) => {
          if (importing.current) event.preventDefault();
        }}
        onEscapeKeyDown={(event) => {
          if (importing.current) event.preventDefault();
        }}
      >
        <DialogHeader>
          <DialogTitle>Импорт истории</DialogTitle>
          <DialogDescription>
            Добавьте историю из JSON-архива. Для продолжения симуляции выберите
            соответствующий облачный инструмент.
          </DialogDescription>
        </DialogHeader>
        <form onSubmit={(event) => void submit(event)} className="grid gap-5">
          <p className="break-all text-sm text-muted-foreground">
            {file?.name}
          </p>
          {data && (
            <>
              <dl className="grid grid-cols-3 gap-3 rounded-md border p-3 text-sm">
                <div>
                  <dt className="text-xs text-muted-foreground">Сессии</dt>
                  <dd className="mt-1 font-medium tabular-nums">
                    {data.archive.tables.sessions.length}
                  </dd>
                </div>
                <div>
                  <dt className="text-xs text-muted-foreground">Сделки</dt>
                  <dd className="mt-1 font-medium tabular-nums">
                    {data.archive.tables.trades.length}
                  </dd>
                </div>
                <div>
                  <dt className="text-xs text-muted-foreground">
                    Сохранённые симуляции
                  </dt>
                  <dd className="mt-1 font-medium tabular-nums">
                    {data.archive.tables.suspendedSimulations.length}
                  </dd>
                </div>
              </dl>
              {data.sources.map((source, index) => {
                const targets = data.cloud.filter((target) =>
                  compatibleInstrument(source, target),
                );
                const id = `${fieldId}-instrument-${index}`;
                return (
                  <div
                    key={source.id}
                    className="grid min-w-0 gap-2 [&>div]:w-full"
                  >
                    <Label htmlFor={id} className="break-words">
                      {source.ticker} · {source.fileName}
                    </Label>
                    <NativeSelect
                      id={id}
                      value={bindings[source.id] ?? ''}
                      disabled={busy}
                      onChange={(event) => {
                        const targetId = event.target.value;
                        setBindings((current) => ({
                          ...current,
                          [source.id]: targetId,
                        }));
                        setError(undefined);
                      }}
                    >
                      <NativeSelectOption value="">
                        Только история, без привязки
                      </NativeSelectOption>
                      {targets.map((target) => (
                        <NativeSelectOption key={target.id} value={target.id}>
                          {target.ticker} · {target.fileName}
                        </NativeSelectOption>
                      ))}
                    </NativeSelect>
                    {!targets.length && (
                      <p className="text-xs text-muted-foreground">
                        Сначала загрузите тот же CSV в облако.
                      </p>
                    )}
                  </div>
                );
              })}
              {data.archive.preferences && (
                <div className="flex items-center gap-2">
                  <Checkbox
                    id={`${fieldId}-preferences`}
                    checked={includePreferences}
                    disabled={busy}
                    onCheckedChange={(checked) => {
                      setIncludePreferences(checked === true);
                      setError(undefined);
                    }}
                  />
                  <Label htmlFor={`${fieldId}-preferences`}>
                    Перенести настройки
                  </Label>
                </div>
              )}
              <p className="text-xs text-muted-foreground">
                Существующие записи останутся без изменений.
              </p>
            </>
          )}
          {loading && !preparationError && (
            <p role="status" className="flex items-center gap-2 text-sm">
              <LoaderCircle className="size-4 animate-spin" />
              Проверяем архив и облачные инструменты…
            </p>
          )}
          {preparationError && (
            <div className="grid gap-2">
              <p role="alert" className="form-error">
                {preparationError}
              </p>
              <Button
                type="button"
                variant="outline"
                disabled={busy}
                onClick={() => setRevision((value) => value + 1)}
              >
                Повторить проверку
              </Button>
            </div>
          )}
          {progress && (
            <div role="status" className="grid gap-2 text-sm">
              <p>
                {progress.phase}: {progress.completed}/{progress.total}
              </p>
              <progress
                aria-label="Прогресс импорта истории"
                className="h-2 w-full accent-foreground"
                value={progress.completed}
                max={Math.max(1, progress.total)}
              />
            </div>
          )}
          {error && (
            <p role="alert" className="form-error">
              {error}
            </p>
          )}
          <DialogFooter>
            <Button
              type="button"
              variant="outline"
              disabled={busy}
              onClick={onClose}
            >
              Отмена
            </Button>
            <Button
              type="submit"
              disabled={busy || loading || Boolean(preparationError)}
            >
              {busy ? (
                <LoaderCircle className="size-4 animate-spin" />
              ) : (
                <Upload className="size-4" />
              )}
              {busy ? 'Импортируем…' : 'Импортировать'}
            </Button>
          </DialogFooter>
        </form>
      </DialogContent>
    </Dialog>
  );
}
