import { LoaderCircle, Play } from 'lucide-react';
import { type FormEvent, useEffect, useState } from 'react';
import type { MarketRepository } from '../application/market-repository';
import {
  checkSimulationAvailability,
  selectSimulationInstruments,
} from '../application/simulation-availability';
import { utcTime } from '../chart/time-format';
import type { Instrument } from '../domain/market';
import {
  type SimulationSettings,
  validateSimulationInstruments,
} from '../domain/simulation';
import { validateInitialBalance } from '../domain/trading';
import {
  DateTimePicker,
  dateTimeTimestamp,
  dateTimeValue,
} from './DateTimePicker';
import { MultiValueFilter } from './MultiValueFilter';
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
import { Input } from './ui/input';
import { Label } from './ui/label';

interface Props {
  open: boolean;
  instrument: Instrument;
  instruments: Instrument[];
  repository: Pick<MarketRepository, 'loadSeconds'>;
  onOpenChange: (open: boolean) => void;
  onStart: (
    settings: SimulationSettings,
    initialBalance: number,
    selected: Instrument[],
  ) => void | Promise<void>;
}

export function SimulationDialog({
  open,
  instrument,
  instruments,
  repository,
  onOpenChange,
  onStart,
}: Props) {
  const [start, setStart] = useState(() => dateTimeValue(instrument.firstTime));
  const [end, setEnd] = useState(() => dateTimeValue(instrument.lastTime));
  const [toEnd, setToEnd] = useState(true);
  const [speed, setSpeed] = useState('1');
  const [balance, setBalance] = useState('1000');
  const [error, setError] = useState<string>();
  const [busy, setBusy] = useState(false);
  const [selectedIds, setSelectedIds] = useState<readonly string[]>();
  const startTime = dateTimeTimestamp(start);
  const selected = selectSimulationInstruments(
    instruments,
    instrument,
    selectedIds,
  );
  const endTime = toEnd
    ? Math.ceil(
        selected.length
          ? Math.max(...selected.map((item) => item.lastTime))
          : instrument.lastTime,
      )
    : dateTimeTimestamp(end);
  const minTime = Math.min(...instruments.map((item) => item.firstTime));
  const maxTime = Math.max(...instruments.map((item) => item.lastTime));
  const [availability, setAvailability] =
    useState<Awaited<ReturnType<typeof checkSimulationAvailability>>>();
  const validPeriod =
    Number.isFinite(startTime) &&
    Number.isFinite(endTime) &&
    startTime < endTime;
  const checking =
    validPeriod &&
    (availability?.startTime !== startTime || availability.endTime !== endTime);
  const disabledIds = availability?.unavailable ?? [];
  const plan =
    validPeriod && !checking ? availability?.prepareStart(selected) : undefined;

  useEffect(() => {
    if (!open || !validPeriod) {
      setAvailability(undefined);
      return;
    }
    const controller = new AbortController();
    const { signal } = controller;
    const timer = setTimeout(() => {
      void checkSimulationAvailability(
        instruments,
        { startTime, endTime },
        repository,
        signal,
      )
        .then((result) => {
          if (!signal.aborted) setAvailability(result);
        })
        .catch((cause: unknown) => {
          if (!signal.aborted)
            setError(
              cause instanceof Error
                ? cause.message
                : 'Не удалось проверить период симуляции.',
            );
        });
    }, 200);
    return () => {
      clearTimeout(timer);
      controller.abort();
    };
  }, [instruments, repository, open, startTime, endTime, validPeriod]);

  useEffect(() => {
    if (!open) return;
    setStart(dateTimeValue(instrument.firstTime));
    setSelectedIds(undefined);
    setEnd(dateTimeValue(instrument.lastTime));
    setToEnd(true);
    setSpeed('1');
    setBalance('1000');
    setError(undefined);
  }, [open, instrument.firstTime, instrument.lastTime]);

  async function startSimulation(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    setError(undefined);
    const settings: SimulationSettings = {
      startTime,
      endTime,
      speed: Number(speed),
      ...(plan &&
        plan.firstQuoteTime > startTime && {
          firstQuoteTime: plan.firstQuoteTime,
        }),
    };
    try {
      if (checking) return;
      const participants = plan?.participants ?? [];
      validateSimulationInstruments(settings, participants);
      const initialBalance = Number(balance);
      validateInitialBalance(initialBalance);
      setBusy(true);
      await onStart(settings, initialBalance, participants);
      onOpenChange(false);
    } catch (cause) {
      setError(
        cause instanceof Error ? cause.message : 'Не удалось начать симуляцию.',
      );
    } finally {
      setBusy(false);
    }
  }

  return (
    <Dialog
      open={open}
      onOpenChange={(nextOpen) => !busy && onOpenChange(nextOpen)}
    >
      <DialogContent className="simulation-dialog max-h-[calc(100dvh-2rem)] overflow-y-auto">
        <DialogHeader>
          <div className="dialog-symbol">
            <Play size={20} strokeWidth={1.5} />
          </div>
          <DialogTitle>Начать симуляцию</DialogTitle>
          <DialogDescription>
            Выберите инструменты, период и скорость воспроизведения. Дата и
            время указаны по UTC.
          </DialogDescription>
        </DialogHeader>
        <form onSubmit={startSimulation} className="simulation-form grid gap-5">
          <DateTimePicker
            id="simulation-start"
            label="Начало симуляции"
            value={start}
            onChange={setStart}
            minTime={minTime}
            maxTime={maxTime}
          />
          <div className="simulation-period grid gap-3">
            <DateTimePicker
              id="simulation-end"
              label="Конец симуляции"
              value={toEnd ? dateTimeValue(endTime) : end}
              onChange={setEnd}
              minTime={minTime}
              maxTime={maxTime}
              disabled={toEnd}
            />
            <div className="simulation-checkbox-row flex items-center gap-2">
              <Checkbox
                id="simulation-to-end"
                checked={toEnd}
                onCheckedChange={(checked) => {
                  if (!checked) setEnd(dateTimeValue(endTime));
                  setToEnd(checked === true);
                }}
              />
              <Label
                htmlFor="simulation-to-end"
                className="text-xs font-normal"
              >
                до конца доступного графика
              </Label>
            </div>
          </div>
          <div className="form-field min-w-0">
            <Label htmlFor="simulation-instruments">
              Инструменты
              {checking && (
                <LoaderCircle
                  className="size-3 animate-spin"
                  aria-label="Проверяем доступность котировок"
                />
              )}
            </Label>
            <MultiValueFilter
              id="simulation-instruments"
              name="Инструменты"
              options={instruments.map((item) => item.id)}
              optionLabel={(id) =>
                instruments.find((item) => item.id === id)?.ticker ?? id
              }
              value={selectedIds ?? []}
              emptyLabel={
                selectedIds === undefined &&
                !disabledIds.includes(instrument.id)
                  ? `По умолчанию — ${instrument.ticker}`
                  : undefined
              }
              onChange={(ids) => {
                setSelectedIds(ids);
                setError(undefined);
              }}
              disabledOptions={disabledIds}
              disabled={busy || checking || !validPeriod}
              showSelected
            />
            {plan && plan.firstQuoteTime > startTime && (
              <p className="simulation-help mt-1 text-xs text-muted-foreground">
                Первая котировка — {plan.participants[0].ticker},{' '}
                {utcTime.format(plan.firstQuoteTime * 1000)} UTC.
              </p>
            )}
            {validPeriod &&
              !checking &&
              Boolean(availability?.failed.length) && (
                <p className="form-error" role="alert">
                  Не удалось проверить котировки для{' '}
                  {availability?.failed.join(', ')}.
                </p>
              )}
          </div>
          <div className="form-field">
            <Label htmlFor="simulation-start-speed">Скорость времени</Label>
            <div className="flex items-center gap-3">
              <Input
                id="simulation-start-speed"
                className="max-w-28 tabular-nums"
                type="number"
                min="0"
                step="any"
                value={speed}
                onChange={(event) => setSpeed(event.target.value)}
                required
              />
              <span className="text-xs text-muted-foreground">
                × реального времени
              </span>
            </div>
            <p className="simulation-help mt-1 text-xs text-muted-foreground">
              Например, 2 — вдвое быстрее, 10 — в десять раз быстрее.
            </p>
          </div>
          <div className="form-field">
            <Label htmlFor="simulation-initial-balance">
              Баланс демосчёта, USD
            </Label>
            <Input
              id="simulation-initial-balance"
              type="number"
              min="0"
              step="any"
              value={balance}
              onChange={(event) => setBalance(event.target.value)}
              required
            />
            <p className="simulation-help mt-1 text-xs text-muted-foreground">
              Начальная сумма только для этой торговой сессии.
            </p>
          </div>
          {error && (
            <p className="form-error" role="alert">
              {error}
            </p>
          )}
          <DialogFooter className="dialog-actions">
            <Button
              type="button"
              variant="outline"
              disabled={busy}
              onClick={() => onOpenChange(false)}
            >
              Отмена
            </Button>
            <Button type="submit" disabled={busy || checking}>
              {busy ? (
                <LoaderCircle size={15} className="animate-spin" />
              ) : (
                <Play size={15} />
              )}
              {busy ? 'Открываем сессию…' : 'Начать'}
            </Button>
          </DialogFooter>
        </form>
      </DialogContent>
    </Dialog>
  );
}
