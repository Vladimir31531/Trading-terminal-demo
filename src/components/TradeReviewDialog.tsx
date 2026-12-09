import { LoaderCircle, Maximize2, Minus, X } from 'lucide-react';
import {
  useCallback,
  useEffect,
  useRef,
  useState,
  useSyncExternalStore,
} from 'react';
import type { SimulationEngine } from '../application/simulation-engine';
import type { TradingEngine } from '../application/trading-engine';
import {
  type TradeCharacteristic,
  validateTradeCharacteristicEdits,
  validateTradeCharacteristicSelections,
} from '../domain/trade-characteristics';
import type {
  ClosedTrade,
  PendingTradeReview,
  TradePhoto,
  TradeReviewDetails,
} from '../domain/trading';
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
import { Input } from './ui/input';
import { Label } from './ui/label';
import { NativeSelect, NativeSelectOption } from './ui/native-select';
import { Textarea } from './ui/textarea';

const noReviews: PendingTradeReview[] = [];
const moneyFormat = new Intl.NumberFormat('ru-RU', {
  style: 'currency',
  currency: 'USD',
});
const timeFormat = new Intl.DateTimeFormat('ru-RU', {
  timeZone: 'UTC',
  dateStyle: 'short',
  timeStyle: 'medium',
});

interface Props {
  engine?: TradingEngine;
  simulation?: SimulationEngine;
}

/** Also recovers staged executions after the application was closed. */
export function TradeReviewDialog({ engine, simulation }: Props) {
  const [staged, setStaged] = useState<PendingTradeReview[]>([]);
  const [characteristics, setCharacteristics] = useState<TradeCharacteristic[]>(
    [],
  );
  const [loading, setLoading] = useState(true);
  const [loadError, setLoadError] = useState<string>();
  const [retry, setRetry] = useState(0);
  const subscribe = useCallback(
    (listener: () => void) => engine?.subscribe(listener) ?? (() => {}),
    [engine],
  );
  const getReviews = useCallback(
    () => engine?.getSnapshot().pendingTradeReviews ?? noReviews,
    [engine],
  );
  const active = useSyncExternalStore(subscribe, getReviews, getReviews);

  // biome-ignore lint/correctness/useExhaustiveDependencies: retry restarts subscriptions after an IndexedDB read failure.
  useEffect(() => {
    setLoading(true);
    setLoadError(undefined);
    const onError = (cause: unknown) => {
      setLoadError(
        cause instanceof Error
          ? cause.message
          : 'Не удалось прочитать характеристики сделок.',
      );
      setLoading(false);
    };
    const stopCharacteristics = tradingHistory.watchCharacteristics((items) => {
      setCharacteristics(items);
      setLoading(false);
    }, onError);
    const stopReviews = tradingHistory.watchPendingTradeReviews(
      setStaged,
      onError,
    );
    return () => {
      stopCharacteristics();
      stopReviews();
    };
  }, [retry]);

  const reviews = [
    ...new Map(
      [...staged, ...active].map((item) => [item.trade.id, item]),
    ).values(),
  ].sort(
    (left, right) =>
      left.trade.sessionId.localeCompare(right.trade.sessionId) ||
      left.balanceEntry.sequence - right.balanceEntry.sequence,
  );
  const review = reviews[0];
  const needsReview = Boolean(review);
  const canContinue =
    simulation !== undefined &&
    !['finished', 'error'].includes(simulation.getSnapshot().status);
  useEffect(() => {
    if (!needsReview || !simulation) return;
    simulation.pause();
    const release = simulation.hold();
    // The chart stays interactive when minimized; Play/Space must still wait.
    const stop = simulation.subscribe(() => {
      const { status } = simulation.getSnapshot();
      if (status === 'playing' || status === 'loading') simulation.pause();
    });
    return () => {
      stop();
      simulation.pause();
      release();
    };
  }, [needsReview, simulation]);

  async function save(
    characteristics: Record<string, string>,
    details: TradeReviewDetails,
  ) {
    if (!review) return;
    if (active.some((item) => item.trade.id === review.trade.id) && engine)
      await engine.saveTradeReview(review.trade.id, characteristics, details);
    else
      await tradingHistory.saveClosedTrade(
        { ...review.trade, ...details, characteristics },
        review.balanceEntry,
      );
    setStaged((items) =>
      items.filter((item) => item.trade.id !== review.trade.id),
    );
  }

  if (review)
    return (
      <TradeReviewForm
        key={review.trade.id}
        trade={review.trade}
        characteristics={characteristics}
        canContinue={canContinue}
        remaining={reviews.length}
        loading={loading}
        loadError={loadError}
        onRetry={() => setRetry((value) => value + 1)}
        onSave={save}
      />
    );

  return (
    <Dialog open={Boolean(loadError)}>
      <DialogContent
        showCloseButton={false}
        className="max-h-[calc(100dvh-2rem)] overflow-y-auto bg-white"
        onEscapeKeyDown={(event) => event.preventDefault()}
        onPointerDownOutside={(event) => event.preventDefault()}
        onInteractOutside={(event) => event.preventDefault()}
      >
        <DialogHeader>
          <DialogTitle>Характеристики закрытой сделки</DialogTitle>
          <DialogDescription>
            Не удалось загрузить данные для заполнения сделки.
          </DialogDescription>
        </DialogHeader>
        {loadError && (
          <>
            <p className="form-error" role="alert">
              {loadError}
            </p>
            <Button onClick={() => setRetry((value) => value + 1)}>
              Повторить загрузку
            </Button>
          </>
        )}
      </DialogContent>
    </Dialog>
  );
}

export function TradeReviewForm({
  trade,
  characteristics,
  canContinue = false,
  remaining = 1,
  loading = false,
  loadError,
  onRetry,
  onSave,
  onCancel,
}: {
  trade: ClosedTrade;
  characteristics: readonly TradeCharacteristic[];
  canContinue?: boolean;
  remaining?: number;
  loading?: boolean;
  loadError?: string;
  onRetry?: () => void;
  onSave: (
    values: Record<string, string>,
    details: TradeReviewDetails,
  ) => Promise<void>;
  onCancel?: () => void;
}) {
  const editing = onCancel !== undefined;
  const [values, setValues] = useState<Record<string, string>>(() => ({
    ...trade.characteristics,
  }));
  const [hesitated, setHesitated] = useState<boolean | undefined>(
    trade.hesitated ?? (editing ? undefined : false),
  );
  const [comment, setComment] = useState(trade.comment ?? '');
  const [photo, setPhoto] = useState<TradePhoto | undefined>(trade.photo);
  const [photoError, setPhotoError] = useState<string>();
  const photoInput = useRef<HTMLInputElement>(null);
  const [minimized, setMinimized] = useState(false);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string>();

  async function submit(event: React.FormEvent) {
    event.preventDefault();
    if (busy || loading || loadError || photoError) return;
    setError(undefined);
    try {
      const selected = editing
        ? { ...values }
        : Object.fromEntries(
            characteristics.map((item) => [item.id, values[item.id] ?? '']),
          );
      if (editing)
        validateTradeCharacteristicEdits(
          characteristics,
          selected,
          trade.characteristics ?? {},
        );
      else validateTradeCharacteristicSelections(characteristics, selected);
      setBusy(true);
      await onSave(selected, {
        hesitated,
        comment: comment.trim() || undefined,
        photo,
      });
    } catch (cause) {
      setError(
        cause instanceof Error
          ? cause.message
          : 'Не удалось сохранить сделку. Повторите попытку.',
      );
    } finally {
      setBusy(false);
    }
  }

  return (
    <>
      <Dialog
        open={!minimized}
        onOpenChange={(open) => {
          if (!open && !busy) onCancel?.();
        }}
      >
        <DialogContent
          showCloseButton={editing && !busy}
          className="max-h-[calc(100dvh-2rem)] overflow-y-auto bg-white"
          onEscapeKeyDown={(event) => {
            if (!editing || busy) event.preventDefault();
          }}
          onPointerDownOutside={(event) => {
            if (!editing || busy) event.preventDefault();
          }}
          onInteractOutside={(event) => {
            if (!editing || busy) event.preventDefault();
          }}
        >
          <DialogHeader className="pr-8">
            <DialogTitle>
              {editing
                ? 'Редактирование сделки'
                : 'Характеристики закрытой сделки'}
            </DialogTitle>
            <DialogDescription>
              {editing ? (
                'Измените характеристики, комментарий или фото. Данные исполнения сделки зафиксированы.'
              ) : (
                <>
                  {canContinue
                    ? 'Симуляция на паузе.'
                    : 'Цена и результат сделки зафиксированы.'}{' '}
                  Заполните характеристики перед записью сделки в историю.
                  {remaining > 1 && ` Осталось сделок: ${remaining}.`}
                </>
              )}
            </DialogDescription>
          </DialogHeader>
          {!editing && (
            <Button
              type="button"
              variant="ghost"
              size="icon-sm"
              className="absolute top-3 right-3"
              aria-label="Свернуть окно"
              title="Свернуть окно и посмотреть график"
              disabled={busy}
              onClick={() => setMinimized(true)}
            >
              <Minus className="size-4" />
            </Button>
          )}
          {loadError && (
            <div className="grid gap-2">
              <p className="form-error" role="alert">
                {loadError}
              </p>
              <Button type="button" variant="outline" onClick={onRetry}>
                Повторить загрузку
              </Button>
            </div>
          )}
          <form onSubmit={(event) => void submit(event)} className="grid gap-5">
            <div className="rounded-md border bg-muted/30 p-3 text-sm">
              <div className="flex flex-wrap justify-between gap-2 font-medium">
                <span>
                  {trade.ticker} · #{trade.ticket} · {trade.side.toUpperCase()}{' '}
                  {trade.volume}
                </span>
                <span
                  className={
                    trade.profit >= 0
                      ? 'trade-profit-positive'
                      : 'trade-profit-negative'
                  }
                >
                  {moneyFormat.format(trade.profit)}
                </span>
              </div>
              <p className="mt-1 text-xs text-muted-foreground">
                Закрыта {timeFormat.format(trade.closedAt * 1000)} UTC
              </p>
            </div>
            {loading ? (
              <p role="status" className="flex items-center gap-2 text-sm">
                <LoaderCircle className="size-4 animate-spin" /> Загружаем
                характеристики…
              </p>
            ) : characteristics.length ? (
              characteristics.map((item) => (
                <div key={item.id} className="grid gap-2">
                  <Label htmlFor={`trade-characteristic-${item.id}`}>
                    {item.name}
                  </Label>
                  <NativeSelect
                    id={`trade-characteristic-${item.id}`}
                    className="min-w-64 max-w-full bg-white"
                    value={
                      editing || item.values.includes(values[item.id])
                        ? (values[item.id] ?? '')
                        : ''
                    }
                    required={!editing}
                    disabled={busy}
                    onChange={(event) =>
                      setValues((current) => ({
                        ...current,
                        [item.id]: event.target.value,
                      }))
                    }
                  >
                    <NativeSelectOption value="">
                      {editing ? '- (без значения)' : 'Выберите значение'}
                    </NativeSelectOption>
                    {editing &&
                      trade.characteristics?.[item.id] &&
                      !item.values.includes(trade.characteristics[item.id]) && (
                        <NativeSelectOption
                          value={trade.characteristics[item.id]}
                        >
                          {trade.characteristics[item.id]} (из истории)
                        </NativeSelectOption>
                      )}
                    {item.values.map((value) => (
                      <NativeSelectOption key={value} value={value}>
                        {value}
                      </NativeSelectOption>
                    ))}
                  </NativeSelect>
                </div>
              ))
            ) : (
              <p className="text-sm text-muted-foreground">
                {editing
                  ? 'В справочнике нет характеристик. Прежние значения сделки сохранятся.'
                  : 'Характеристики пока не созданы. Их можно добавить в разделе «Торговые сессии» → «Характеристики сделок». Эта сделка сохранится без характеристик.'}
              </p>
            )}
            <div className="flex items-center gap-2">
              <Checkbox
                id="trade-review-hesitated"
                checked={hesitated ?? false}
                disabled={busy}
                onCheckedChange={(checked) => setHesitated(checked === true)}
              />
              <Label htmlFor="trade-review-hesitated">Сомневался?</Label>
            </div>
            <div className="grid gap-2">
              <Label htmlFor="trade-review-comment">Комментарий</Label>
              <Textarea
                id="trade-review-comment"
                value={comment}
                disabled={busy}
                className="max-h-48 min-h-24 resize-y"
                placeholder="Заметки о сделке"
                onChange={(event) => setComment(event.target.value)}
              />
            </div>
            <div className="grid min-w-0 gap-2">
              <Label htmlFor="trade-review-photo-clipboard">Фото</Label>
              <div className="flex min-w-0 items-center gap-2">
                <Input
                  id="trade-review-photo-clipboard"
                  readOnly
                  value={photo?.name ?? ''}
                  placeholder="Вставьте скриншот: Ctrl+V"
                  disabled={busy}
                  aria-keyshortcuts="Control+V Meta+V"
                  aria-invalid={Boolean(photoError)}
                  aria-describedby={`trade-review-photo-hint${photoError ? ' trade-review-photo-error' : ''}`}
                  onPaste={(event) => {
                    if (busy) return;
                    const item = Array.from(event.clipboardData.items).find(
                      (item) =>
                        item.kind === 'file' && item.type.startsWith('image/'),
                    );
                    const file = item?.getAsFile();
                    if (!file) return;
                    event.preventDefault();
                    setPhotoError(undefined);
                    setPhoto({
                      name: file.name || 'Скриншот из буфера обмена',
                      blob: file,
                    });
                    if (photoInput.current) photoInput.current.value = '';
                  }}
                />
                <Button
                  type="button"
                  variant="outline"
                  disabled={busy}
                  aria-label="Выбрать фото с компьютера"
                  onClick={() => photoInput.current?.click()}
                >
                  Выбрать файл
                </Button>
                {(photo || photoError) && (
                  <Button
                    type="button"
                    variant="ghost"
                    size="icon-xs"
                    aria-label={photo ? 'Убрать фото' : 'Сбросить выбор фото'}
                    disabled={busy}
                    onClick={() => {
                      setPhoto(undefined);
                      setPhotoError(undefined);
                      if (photoInput.current) photoInput.current.value = '';
                    }}
                  >
                    <X className="size-3.5" />
                  </Button>
                )}
              </div>
              <p
                id="trade-review-photo-hint"
                className="text-xs text-muted-foreground"
              >
                Нажмите поле и вставьте фото из буфера обмена или выберите файл.
              </p>
              <Input
                ref={photoInput}
                id="trade-review-photo"
                type="file"
                accept="image/*"
                hidden
                disabled={busy}
                onChange={(event) => {
                  const file = event.target.files?.[0];
                  if (!file) return;
                  if (!file.type.startsWith('image/')) {
                    setPhotoError('Выберите файл изображения.');
                    event.target.value = '';
                    return;
                  }
                  setPhotoError(undefined);
                  setPhoto({ name: file.name, blob: file });
                }}
              />
              {photoError && (
                <p
                  id="trade-review-photo-error"
                  className="form-error"
                  role="alert"
                >
                  {photoError}
                </p>
              )}
            </div>
            {error && (
              <p className="form-error" role="alert">
                {error}
              </p>
            )}
            <DialogFooter>
              {editing && (
                <Button
                  type="button"
                  variant="outline"
                  disabled={busy}
                  onClick={onCancel}
                >
                  Отмена
                </Button>
              )}
              <Button
                type="submit"
                disabled={
                  busy || loading || Boolean(loadError) || Boolean(photoError)
                }
              >
                {busy && <LoaderCircle className="size-4 animate-spin" />}
                {busy
                  ? 'Сохраняем…'
                  : editing
                    ? 'Сохранить изменения'
                    : 'Сохранить в историю'}
              </Button>
            </DialogFooter>
            {!editing && canContinue && (
              <p className="text-xs text-muted-foreground">
                После сохранения симуляция останется на паузе. Продолжить —
                кнопка ▶ или пробел.
              </p>
            )}
          </form>
        </DialogContent>
      </Dialog>
      {!editing && minimized && (
        <aside
          className="fixed right-4 bottom-4 z-40 grid max-w-[calc(100vw-2rem)] gap-2 rounded-lg border bg-white p-3 shadow-lg"
          aria-label="Ожидает заполнения закрытая сделка"
        >
          <p className="text-sm font-medium">
            {trade.ticker} · Сделка #{trade.ticket}
          </p>
          <p className="text-xs text-muted-foreground">
            {canContinue ? 'Симуляция на паузе. ' : ''}Данные формы сохранены.
          </p>
          <Button
            type="button"
            variant="outline"
            size="sm"
            onClick={() => setMinimized(false)}
          >
            <Maximize2 className="size-3.5" /> Вернуться к заполнению
          </Button>
        </aside>
      )}
    </>
  );
}
