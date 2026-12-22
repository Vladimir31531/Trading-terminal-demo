import { LoaderCircle } from 'lucide-react';
import type { SessionRecovery } from '../domain/saved-simulation';
import { Button } from './ui/button';
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from './ui/dialog';

const dateFormat = new Intl.DateTimeFormat('ru-RU', {
  timeZone: 'UTC',
  dateStyle: 'short',
  timeStyle: 'medium',
});
const moneyFormat = new Intl.NumberFormat('ru-RU', {
  style: 'currency',
  currency: 'USD',
});

export function SimulationRecoveryDialog({
  recovery,
  busy,
  error,
  onClose,
  onConfirm,
}: {
  recovery?: SessionRecovery;
  busy: boolean;
  error?: string;
  onClose(): void;
  onConfirm(): void;
}) {
  return (
    <Dialog
      open={Boolean(recovery)}
      onOpenChange={(open) => {
        if (!open && !busy) onClose();
      }}
    >
      <DialogContent
        className="bg-white"
        showCloseButton={!busy}
        onEscapeKeyDown={(event) => {
          if (busy) event.preventDefault();
        }}
        onInteractOutside={(event) => {
          if (busy) event.preventDefault();
        }}
      >
        <DialogHeader>
          <DialogTitle>Восстановить несохранённую симуляцию</DialogTitle>
          <DialogDescription>
            Точной сохранённой копии нет. Продолжение начнётся с последней
            записанной сделки, а если сделок ещё нет — с начала сессии. История
            сделок и баланс сохранятся. Несохранённые открытые ордера и рисунки
            восстановить невозможно.
          </DialogDescription>
        </DialogHeader>
        {recovery && (
          <dl className="grid grid-cols-2 gap-x-4 gap-y-2 rounded-md border bg-muted/30 p-3 text-sm">
            <dt>{recovery.saved.instruments ? 'Инструменты' : 'Инструмент'}</dt>
            <dd>
              {recovery.saved.instruments
                ?.map((item) => item.ticker)
                .join(', ') ?? recovery.saved.instrument.ticker}
            </dd>
            <dt>Продолжить с (UTC)</dt>
            <dd>{dateFormat.format(recovery.saved.replay.time * 1000)}</dd>
            <dt>Записано сделок</dt>
            <dd>{recovery.tradeCount}</dd>
            <dt>Баланс</dt>
            <dd>
              {moneyFormat.format(recovery.saved.trading.snapshot.balance)}
            </dd>
          </dl>
        )}
        <p className="text-xs text-muted-foreground">
          {recovery?.saved.instruments
            ? `Воспроизведение откроется на паузе. Конец симуляции — ${dateFormat.format(recovery.saved.settings.endTime * 1000)} UTC, скорость — ${recovery.saved.replay.speed}×.`
            : 'Воспроизведение откроется на паузе, со скоростью 1× и периодом до конца доступных данных.'}
        </p>
        {error && (
          <p className="form-error" role="alert">
            {error}
          </p>
        )}
        <DialogFooter>
          <Button variant="outline" disabled={busy} onClick={onClose}>
            Отмена
          </Button>
          <Button disabled={busy} onClick={onConfirm}>
            {busy && <LoaderCircle className="size-4 animate-spin" />}
            {busy ? 'Восстанавливаем…' : 'Восстановить и продолжить'}
          </Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );
}
