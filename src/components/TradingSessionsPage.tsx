import { ArrowLeft, LoaderCircle, Play, Trash2 } from 'lucide-react';
import { useEffect, useState } from 'react';
import type { SavedSimulationSummary } from '../domain/saved-simulation';
import type { TradeCharacteristic } from '../domain/trade-characteristics';
import type {
  BalanceHistoryEntry,
  ClosedTrade,
  TradingSessionSummary,
} from '../domain/trading';
import { tradingHistory } from '../infrastructure/trading-history';
import { CustomSessionAnalytics } from './CustomSessionAnalytics';
import { SessionProfitLoss, SessionSummary } from './SessionAnalytics';
import { TradeCharacteristicsPage } from './TradeCharacteristicsPage';
import { TradingSessionHistory } from './TradingSessionHistory';
import { Button } from './ui/button';
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from './ui/dialog';
import { Tabs, TabsContent, TabsList, TabsTrigger } from './ui/tabs';

const dateFormat = new Intl.DateTimeFormat('ru-RU', {
  timeZone: 'UTC',
  dateStyle: 'short',
  timeStyle: 'medium',
});
const moneyFormat = new Intl.NumberFormat('ru-RU', {
  minimumFractionDigits: 2,
  maximumFractionDigits: 2,
});

function sessionInstruments(session: TradingSessionSummary): string {
  return (
    session.instruments?.map((item) => item.ticker).join(', ') ?? session.ticker
  );
}

interface Props {
  onBack: () => void;
  onBeforeDelete: (sessionId: string) => Promise<void>;
  savedSimulations: readonly SavedSimulationSummary[];
  onResume: (sessionId: string) => Promise<void>;
  resumeDisabled?: boolean;
  activeSessionId?: string;
  onDeleteTrade?: (trade: ClosedTrade) => Promise<void>;
}

export function TradingSessionsPage({
  onBack,
  onBeforeDelete,
  savedSimulations,
  onResume,
  resumeDisabled = false,
  activeSessionId,
  onDeleteTrade,
}: Props) {
  const [sessions, setSessions] = useState<TradingSessionSummary[]>([]);
  const [selectedId, setSelectedId] = useState<string>();
  const [trades, setTrades] = useState<ClosedTrade[]>([]);
  const [balanceHistory, setBalanceHistory] = useState<BalanceHistoryEntry[]>(
    [],
  );
  const [deleting, setDeleting] = useState<TradingSessionSummary>();
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string>();
  const [deletionError, setDeletionError] = useState<string>();
  const [tradesLoading, setTradesLoading] = useState(false);
  const [balanceLoading, setBalanceLoading] = useState(false);
  const [tradesError, setTradesError] = useState<string>();
  const [balanceError, setBalanceError] = useState<string>();
  const [busy, setBusy] = useState(false);
  const [resumingId, setResumingId] = useState<string>();
  const [resumeError, setResumeError] = useState<string>();
  const [characteristics, setCharacteristics] = useState<TradeCharacteristic[]>(
    [],
  );
  const [characteristicsError, setCharacteristicsError] = useState<string>();
  const [characteristicsLoading, setCharacteristicsLoading] = useState(true);
  const [tradesLoaded, setTradesLoaded] = useState(false);
  const [balanceLoaded, setBalanceLoaded] = useState(false);
  const [characteristicsLoaded, setCharacteristicsLoaded] = useState(false);
  const selected = sessions.find((session) => session.id === selectedId);
  const detailError =
    error ?? tradesError ?? balanceError ?? characteristicsError;
  const retainDetails = tradesLoaded && balanceLoaded && characteristicsLoaded;
  const savedBySession = new Map(
    savedSimulations.map((saved) => [saved.sessionId, saved]),
  );

  useEffect(() => {
    return tradingHistory.watchCharacteristics(
      (items) => {
        setCharacteristics(items);
        setCharacteristicsError(undefined);
        setCharacteristicsLoading(false);
        setCharacteristicsLoaded(true);
      },
      (cause) => {
        setCharacteristicsError(
          cause instanceof Error
            ? cause.message
            : 'Не удалось прочитать характеристики сделок.',
        );
        setCharacteristicsLoading(false);
      },
    );
  }, []);

  useEffect(() => {
    return tradingHistory.watchSessions(
      (items) => {
        setSessions(items);
        setError(undefined);
        setLoading(false);
      },
      (cause) => {
        setError(
          cause instanceof Error
            ? cause.message
            : 'Не удалось прочитать торговые сессии.',
        );
        setLoading(false);
      },
    );
  }, []);

  useEffect(() => {
    setTrades([]);
    setBalanceHistory([]);
    setTradesLoaded(false);
    setBalanceLoaded(false);
    setTradesError(undefined);
    setBalanceError(undefined);
    setTradesLoading(Boolean(selectedId));
    setBalanceLoading(Boolean(selectedId));
    if (!selectedId) return;
    const unsubscribeTrades = tradingHistory.watchTrades(
      selectedId,
      (items) => {
        setTrades(items);
        setTradesError(undefined);
        setTradesLoaded(true);
        setTradesLoading(false);
      },
      (cause) => {
        setTradesError(
          cause instanceof Error
            ? cause.message
            : 'Не удалось прочитать историю сделок.',
        );
        setTradesLoading(false);
      },
    );
    const unsubscribeBalance = tradingHistory.watchBalanceHistory(
      selectedId,
      (items) => {
        setBalanceHistory(items);
        setBalanceError(undefined);
        setBalanceLoaded(true);
        setBalanceLoading(false);
      },
      (cause) => {
        setBalanceError(
          cause instanceof Error
            ? cause.message
            : 'Не удалось прочитать историю баланса.',
        );
        setBalanceLoading(false);
      },
    );
    return () => {
      unsubscribeTrades();
      unsubscribeBalance();
    };
  }, [selectedId]);

  function openSession(sessionId: string) {
    setTradesLoading(true);
    setBalanceLoading(true);
    setTradesError(undefined);
    setBalanceError(undefined);
    setSelectedId(sessionId);
  }

  async function removeSelected() {
    if (!deleting) return;
    setBusy(true);
    setDeletionError(undefined);
    try {
      await onBeforeDelete(deleting.id);
      await tradingHistory.deleteSession(deleting.id);
      setDeleting(undefined);
      if (selectedId === deleting.id) setSelectedId(undefined);
    } catch (cause) {
      setDeletionError(
        cause instanceof Error
          ? cause.message
          : 'Не удалось удалить торговую сессию.',
      );
    } finally {
      setBusy(false);
    }
  }

  async function resumeSession(sessionId: string) {
    if (busy || resumingId || resumeDisabled) return;
    setResumingId(sessionId);
    setResumeError(undefined);
    try {
      await onResume(sessionId);
    } catch (cause) {
      setResumeError(
        cause instanceof Error
          ? cause.message
          : 'Не удалось продолжить симуляцию.',
      );
    } finally {
      setResumingId(undefined);
    }
  }

  function resumeButton(session: TradingSessionSummary) {
    return (
      <SessionResumeButton
        session={session}
        onResume={resumeSession}
        busy={resumeDisabled || busy || Boolean(resumingId)}
        resuming={resumingId === session.id}
      />
    );
  }

  return (
    <div className={`sessions-page${selectedId ? ' session-detail-page' : ''}`}>
      <div
        className={`sessions-page-header${selectedId ? ' session-detail-header' : ''}`}
      >
        <div>
          <span className="eyebrow">ЖУРНАЛ ТОРГОВЛИ</span>
          <h2>
            {selectedId
              ? selected
                ? sessionInstruments(selected)
                : 'Торговая сессия'
              : 'Торговые сессии'}
          </h2>
          <p>
            {selectedId
              ? selected &&
                `Сессия от ${dateFormat.format(selected.startedAt)} UTC`
              : 'Закрытые сделки и история баланса каждой симуляции.'}
          </p>
        </div>
        <div className="session-detail-actions">
          {selected && resumeButton(selected)}
          {selectedId && (
            <Button
              variant="outline"
              size="sm"
              onClick={() => setSelectedId(undefined)}
            >
              <ArrowLeft size={14} /> Назад к списку
            </Button>
          )}
          <Button variant="outline" size="sm" onClick={onBack}>
            К графику
          </Button>
        </div>
      </div>
      {resumeError && (
        <p className="form-error" role="alert">
          {resumeError}
        </p>
      )}
      {!selectedId && error && (
        <p className="form-error" role="alert">
          {error}
        </p>
      )}
      {selectedId && detailError && retainDetails && (
        <p className="form-error" role="alert">
          Не удалось обновить историю. Показаны ранее загруженные данные.{' '}
          {detailError}
        </p>
      )}
      {selectedId ? (
        detailError && !retainDetails ? (
          <div className="sessions-state" role="alert">
            {detailError}
          </div>
        ) : loading ||
          tradesLoading ||
          balanceLoading ||
          characteristicsLoading ? (
          <div className="sessions-state" role="status">
            <LoaderCircle className="animate-spin" size={18} /> Загружаем
            историю сессии…
          </div>
        ) : selected ? (
          <Tabs
            key={selected.id}
            defaultValue="history"
            className="session-detail-tabs"
          >
            <TabsList aria-label="Разделы торговой сессии">
              <TabsTrigger value="history">История сделок</TabsTrigger>
              <TabsTrigger value="summary">Summary</TabsTrigger>
              <TabsTrigger value="profit-loss">Profit &amp; Loss</TabsTrigger>
              <TabsTrigger value="custom">Custom</TabsTrigger>
            </TabsList>
            <TabsContent value="history" className="session-tab-content">
              <TradingSessionHistory
                session={selected}
                trades={trades}
                balanceHistory={balanceHistory}
                characteristics={characteristics}
                onDeleteTrade={onDeleteTrade}
                onEditTrade={(trade, values, details) =>
                  tradingHistory.updateClosedTradeReview(
                    trade.sessionId,
                    trade.id,
                    values,
                    details,
                  )
                }
              />
            </TabsContent>
            <TabsContent value="summary" className="session-tab-content">
              <SessionSummary
                session={selected}
                trades={trades}
                balanceHistory={balanceHistory}
              />
            </TabsContent>
            <TabsContent value="profit-loss" className="session-tab-content">
              <SessionProfitLoss
                session={selected}
                trades={trades}
                balanceHistory={balanceHistory}
              />
            </TabsContent>
            <TabsContent value="custom" className="session-tab-content">
              <CustomSessionAnalytics
                session={selected}
                trades={trades}
                balanceHistory={balanceHistory}
                characteristics={characteristics}
              />
            </TabsContent>
          </Tabs>
        ) : (
          <div className="sessions-state">
            Торговая сессия больше не существует.
          </div>
        )
      ) : (
        <Tabs defaultValue="sessions" className="min-w-0 gap-5">
          <TabsList aria-label="Разделы журнала торговли">
            <TabsTrigger value="sessions">Торговые сессии</TabsTrigger>
            <TabsTrigger value="characteristics">
              Характеристики сделок
            </TabsTrigger>
          </TabsList>
          <TabsContent value="sessions" className="min-w-0">
            {loading ? (
              <div className="sessions-state">
                <LoaderCircle className="animate-spin" size={18} /> Загружаем
                сессии…
              </div>
            ) : sessions.length ? (
              <div className="sessions-table-scroll">
                <table className="sessions-table">
                  <thead>
                    <tr>
                      <th>Инструмент</th>
                      <th>Начало UTC</th>
                      <th>Завершена UTC</th>
                      <th>Сделок</th>
                      <th>Начальный баланс, USD</th>
                      <th>Баланс, USD</th>
                      <th>Результат</th>
                      <th />
                    </tr>
                  </thead>
                  <tbody>
                    {sessions.map((session) => {
                      const saved =
                        session.endedAt === undefined
                          ? savedBySession.get(session.id)
                          : undefined;
                      return (
                        <tr key={session.id}>
                          <td>
                            <button
                              type="button"
                              className="session-open"
                              onClick={() => openSession(session.id)}
                            >
                              {sessionInstruments(session)}
                            </button>
                          </td>
                          <td>{dateFormat.format(session.startedAt)}</td>
                          <td>
                            {session.endedAt !== undefined
                              ? dateFormat.format(session.endedAt)
                              : session.id === activeSessionId
                                ? 'Активна'
                                : saved
                                  ? 'Приостановлена'
                                  : 'Не сохранена'}
                            {saved && (
                              <small className="block text-muted-foreground">
                                {dateFormat.format(saved.replay.time * 1000)}{' '}
                                UTC
                              </small>
                            )}
                          </td>
                          <td>{session.tradeCount}</td>
                          <td>{formatBalance(session.initialBalance)}</td>
                          <td>{formatBalance(session.balance)}</td>
                          <td
                            className={
                              session.totalProfit >= 0
                                ? 'trade-profit-positive'
                                : 'trade-profit-negative'
                            }
                          >
                            {moneyFormat.format(session.totalProfit)}
                          </td>
                          <td>
                            {resumeButton(session)}
                            <Button
                              type="button"
                              size="icon-xs"
                              variant="ghost"
                              aria-label={`Удалить сессию ${sessionInstruments(session)} от ${dateFormat.format(session.startedAt)}`}
                              title="Удалить сессию"
                              disabled={busy || Boolean(resumingId)}
                              onClick={() => {
                                setDeletionError(undefined);
                                setDeleting(session);
                              }}
                            >
                              <Trash2 size={14} />
                            </Button>
                          </td>
                        </tr>
                      );
                    })}
                  </tbody>
                </table>
              </div>
            ) : (
              <div className="sessions-state">
                Торговых сессий пока нет. Они появятся после запуска симуляции.
              </div>
            )}
          </TabsContent>
          <TabsContent value="characteristics" className="min-w-0">
            <TradeCharacteristicsPage />
          </TabsContent>
        </Tabs>
      )}
      <Dialog
        open={Boolean(deleting)}
        onOpenChange={(open) => !busy && !open && setDeleting(undefined)}
      >
        <DialogContent className="session-delete-dialog">
          <DialogHeader>
            <DialogTitle>Удалить торговую сессию?</DialogTitle>
            <DialogDescription>
              История сделок и баланса этой сессии будет удалена.
            </DialogDescription>
          </DialogHeader>
          {deletionError && (
            <p className="form-error" role="alert">
              {deletionError}
            </p>
          )}
          <DialogFooter className="dialog-actions">
            <Button
              variant="outline"
              disabled={busy}
              onClick={() => setDeleting(undefined)}
            >
              Отмена
            </Button>
            <Button
              variant="destructive"
              disabled={busy}
              onClick={() => void removeSelected()}
            >
              {busy ? 'Удаляем…' : 'Удалить'}
            </Button>
          </DialogFooter>
        </DialogContent>
      </Dialog>
    </div>
  );
}

/** Shared by session rows and detail headers; the caller chooses resume or recovery. */
export function SessionResumeButton({
  session,
  onResume,
  busy = false,
  resuming = false,
}: {
  session: TradingSessionSummary;
  onResume: (sessionId: string) => Promise<void>;
  busy?: boolean;
  resuming?: boolean;
}) {
  if (session.endedAt !== undefined) return null;
  return (
    <Button
      type="button"
      size="sm"
      variant="outline"
      disabled={busy || resuming}
      aria-label={`Продолжить сессию ${sessionInstruments(session)} от ${dateFormat.format(session.startedAt)}`}
      onClick={() => void onResume(session.id)}
    >
      {resuming ? (
        <LoaderCircle className="size-3.5 animate-spin" />
      ) : (
        <Play className="size-3.5" />
      )}
      {resuming ? 'Продолжаем…' : 'Продолжить'}
    </Button>
  );
}

function formatBalance(value: number | undefined): string {
  return value === undefined ? '—' : moneyFormat.format(value);
}
