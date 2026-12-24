import {
  ArrowUpRight,
  ChartCandlestick,
  Database,
  HardDrive,
  History,
  LoaderCircle,
  Pencil,
  Play,
  Plus,
  RefreshCw,
  Trash2,
} from 'lucide-react';
import {
  type ReactNode,
  useCallback,
  useEffect,
  useMemo,
  useRef,
  useState,
} from 'react';
import { hydrateRestoredTradingQuote } from './application/restore-trading-quote';
import { SimulationEngine } from './application/simulation-engine';
import { withSimulationDrawings } from './application/simulation-market-repository';
import { TradingEngine } from './application/trading-engine';
import type { ChartZoom } from './chart/viewport';
import { ChartTimeZoneSelect } from './components/ChartTimeZoneSelect';
import { DeleteInstrumentDialog } from './components/DeleteInstrumentDialog';
import { InstrumentDialog } from './components/InstrumentDialog';
import { MarketChart, type MarketChartHandle } from './components/MarketChart';
import { SimulationControls } from './components/SimulationControls';
import { SimulationDialog } from './components/SimulationDialog';
import { SimulationRecoveryDialog } from './components/SimulationRecoveryDialog';
import { TradeReviewDialog } from './components/TradeReviewDialog';
import { TradingControls } from './components/TradingControls';
import { TradingSessionsPage } from './components/TradingSessionsPage';
import { Button } from './components/ui/button';
import { useSimulationShortcuts } from './components/use-simulation-shortcuts';
import { type Instrument, TIMEFRAMES, type Timeframe } from './domain/market';
import type {
  SavedSimulation,
  SavedSimulationSummary,
  SessionRecovery,
} from './domain/saved-simulation';
import {
  type SimulationSettings,
  validateSimulationInstruments,
  validateSimulationSettings,
} from './domain/simulation';
import {
  type ClosedTrade,
  type TradingSession,
  validateInitialBalance,
} from './domain/trading';
import { loadChartTimeZone } from './infrastructure/chart-preferences';
import { isCloudMode } from './infrastructure/cloud-api';
import { waitForPreferenceWrites } from './infrastructure/cloud-preferences';
import { marketRepository } from './infrastructure/market-repository';
import { tradingHistory } from './infrastructure/trading-history';
import {
  loadTradeInputs,
  savePointValue,
  saveTradeVolume,
  type TradeInputs,
} from './infrastructure/trading-preferences';

function configureTrading(
  engine: TradingEngine,
  instruments: Instrument[],
  saved?: SavedSimulation,
) {
  const inputs = new Map<string, TradeInputs>();
  for (const { id, pointSize } of instruments) {
    const values = loadTradeInputs(id, saved);
    engine.setPointValuePer001(Number(values.pointValue), id, pointSize);
    inputs.set(id, values);
  }
  return inputs;
}

const numberFormat = new Intl.NumberFormat('ru-RU');
function dateRange(instrument: Instrument, dateFormat: Intl.DateTimeFormat) {
  return `${dateFormat.format(instrument.firstTime * 1000)} — ${dateFormat.format(instrument.lastTime * 1000)}`;
}

export default function App({ footerActions }: { footerActions?: ReactNode }) {
  const [instruments, setInstruments] = useState<Instrument[]>([]);
  const [selectedId, setSelectedId] = useState<string>();
  const [timeframe, setTimeframe] = useState<Timeframe>('1m');
  const [timeZone, setTimeZone] = useState(loadChartTimeZone);
  const dateFormat = useMemo(
    () =>
      new Intl.DateTimeFormat('ru-RU', {
        timeZone,
        day: '2-digit',
        month: '2-digit',
        year: 'numeric',
      }),
    [timeZone],
  );
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string>();
  const [dialogOpen, setDialogOpen] = useState(false);
  const [editingInstrument, setEditingInstrument] = useState<Instrument>();
  const [deletingInstrument, setDeletingInstrument] = useState<Instrument>();
  const [simulationDialogOpen, setSimulationDialogOpen] = useState(false);
  const [simulation, setSimulation] = useState<SimulationEngine>();
  const [trading, setTrading] = useState<TradingEngine>();
  const [simulationInstrument, setSimulationInstrument] =
    useState<Instrument>();
  const [drawingSeed, setDrawingSeed] = useState<string>();
  const [savedSimulations, setSavedSimulations] = useState<
    SavedSimulationSummary[]
  >([]);
  const [sessionBusy, setSessionBusy] = useState(false);
  const [sessionError, setSessionError] = useState<string>();
  const [recovery, setRecovery] = useState<SessionRecovery>();
  const [recoveryError, setRecoveryError] = useState<string>();
  const sessionOperation = useRef(false);
  const chart = useRef<MarketChartHandle>(null);
  const chartZoom = useRef<ChartZoom>({});
  const [page, setPage] = useState<'chart' | 'sessions'>('chart');
  const [tradeInputs, setTradeInputs] = useState<
    ReadonlyMap<string, TradeInputs>
  >(() => new Map());
  const inputs = selectedId ? tradeInputs.get(selectedId) : undefined;
  const tradeVolume = inputs?.volume ?? '0.01';
  const selected = instruments.find((item) => item.id === selectedId);
  const inSession = (id: string) =>
    simulation?.instruments?.some((item) => item.id === id) ?? false;
  const activeSimulation =
    simulation &&
    selected &&
    (simulation.datasetId === selected.datasetId || inSession(selected.id))
      ? simulation
      : undefined;
  const activeTrading = activeSimulation ? trading : undefined;
  const restoreSpeed = useSimulationShortcuts(activeSimulation, sessionBusy);
  const savedForInstrument = savedSimulations.find(
    (saved) =>
      saved.instrument.id === selectedId ||
      saved.instruments?.some((item) => item.id === selectedId),
  );
  const simulationRepository = useMemo(
    () =>
      activeSimulation && activeTrading
        ? withSimulationDrawings(
            marketRepository,
            drawingSeed,
            {
              load: () =>
                tradingHistory.loadSessionDrawings(
                  activeTrading.getSnapshot().sessionId,
                ),
              save: (json) =>
                tradingHistory.saveSessionDrawings(
                  activeTrading.getSnapshot().sessionId,
                  json,
                ),
            },
            Boolean(activeSimulation.instruments),
          )
        : undefined,
    [activeSimulation, activeTrading, drawingSeed],
  );
  const chartRepository = simulationRepository ?? marketRepository;

  useEffect(
    () => () => {
      simulation?.destroy();
      trading?.detach();
    },
    [simulation, trading],
  );
  useEffect(
    () =>
      tradingHistory.watchSavedSimulations(setSavedSimulations, (cause) => {
        setSessionError(
          cause instanceof Error
            ? cause.message
            : 'Не удалось прочитать сохранённые симуляции.',
        );
      }),
    [],
  );
  useEffect(() => {
    if (simulation && !activeSimulation) {
      simulation.pause();
      void (async () => {
        await trading?.finish(simulation.getSnapshot().time);
        if (trading?.getSnapshot().error) {
          setSessionError(trading.getSnapshot().error);
          return;
        }
        simulation.destroy();
        setSimulation((current) =>
          current === simulation ? undefined : current,
        );
        setTrading((current) => (current === trading ? undefined : current));
      })();
    }
  }, [simulation, activeSimulation, trading]);

  async function startSimulation(
    settings: SimulationSettings,
    initialBalance: number,
    participants: Instrument[],
  ): Promise<void> {
    validateSimulationInstruments(settings, participants);
    validateInitialBalance(initialBalance);
    const primary = participants[0];
    const sharedClock =
      participants.length > 1 ||
      settings.startTime < primary.firstTime ||
      settings.endTime > primary.lastTime;
    const session: TradingSession = {
      id: crypto.randomUUID(),
      instrumentId: primary.id,
      datasetId: primary.datasetId,
      ticker: primary.ticker,
      ...(sharedClock && {
        instruments: participants,
        simulationSettings: settings,
      }),
      startedAt: Date.now(),
      tradeCount: 0,
      totalProfit: 0,
      initialBalance,
      balance: initialBalance,
      simulationStartTime: settings.startTime,
    };
    const nextTrading = new TradingEngine(session, primary, tradingHistory);
    const settingsByInstrument = configureTrading(nextTrading, participants);
    const next = new SimulationEngine(
      session.instruments ?? primary.datasetId,
      settings,
      marketRepository,
    );
    try {
      await tradingHistory.startSession(session);
    } catch (cause) {
      next.destroy();
      throw cause;
    }
    nextTrading.connect(next);
    simulation?.destroy();
    setSessionError(undefined);
    setDrawingSeed(undefined);
    setSelectedId(primary.id);
    setTradeInputs(settingsByInstrument);
    setSimulationInstrument(primary);
    setTrading(nextTrading);
    setSimulation(next);
    next.start();
  }

  async function updateTradeInput(field: keyof TradeInputs, value: string) {
    if (!selectedId) return;
    setTradeInputs((current) => {
      const previous = current.get(selectedId);
      if (!previous) return current;
      return new Map(current).set(selectedId, { ...previous, [field]: value });
    });
    try {
      if (field === 'volume') await saveTradeVolume(selectedId, value);
      else await savePointValue(selectedId, value);
    } catch (cause) {
      setSessionError(
        cause instanceof Error
          ? cause.message
          : 'Не удалось сохранить настройки инструмента.',
      );
    }
  }

  async function stopSimulation() {
    if (sessionOperation.current) return;
    sessionOperation.current = true;
    setSessionBusy(true);
    try {
      restoreSpeed();
      simulation?.pause();
      const drawings = chart.current?.exportDrawings();
      if (drawings !== undefined && selected)
        await chartRepository.saveDrawings(selected.id, drawings);
      await Promise.all([
        trading?.finish(simulation?.getSnapshot().time),
        waitForPreferenceWrites(),
      ]);
      const persistenceError = trading?.getSnapshot().error;
      if (persistenceError) throw new Error(persistenceError);
      simulation?.destroy();
      setSimulation(undefined);
      setTrading(undefined);
    } catch (cause) {
      setSessionError(
        cause instanceof Error
          ? cause.message
          : 'Не удалось завершить симуляцию.',
      );
    } finally {
      sessionOperation.current = false;
      setSessionBusy(false);
    }
  }

  async function suspendSimulation(): Promise<boolean> {
    if (
      !simulation ||
      !trading ||
      !simulationInstrument ||
      !selected ||
      !simulationRepository ||
      sessionOperation.current
    )
      return false;
    sessionOperation.current = true;
    setSessionBusy(true);
    setSessionError(undefined);
    try {
      restoreSpeed();
      simulation.pause();
      const finished = ['finished', 'error'].includes(
        simulation.getSnapshot().status,
      );
      const drawings =
        chart.current?.exportDrawings() ??
        (await simulationRepository.loadDrawings(selected.id));
      if (drawings !== undefined)
        await simulationRepository.saveDrawings(selected.id, drawings);
      if (finished) {
        await trading.finish(simulation.getSnapshot().time);
        const persistenceError = trading.getSnapshot().error;
        if (persistenceError) throw new Error(persistenceError);
      } else {
        const replay = simulation.exportCheckpoint();
        const [tradingState] = await Promise.all([
          trading.checkpoint(),
          waitForPreferenceWrites(),
        ]);
        const sessionId = tradingState.snapshot.sessionId;
        const savedAt = Date.now();
        const participants = simulation.instruments?.slice();
        await tradingHistory.saveSimulation({
          sessionId,
          instrument: simulationInstrument,
          instruments: participants,
          settings: { ...simulation.settings },
          replay,
          trading: tradingState,
          timeframe,
          tradeVolume,
          ...(participants && {
            tradeVolumes: Object.fromEntries(
              Array.from(tradeInputs, ([id, input]) => [id, input.volume]),
            ),
          }),
          drawings: simulationRepository.exportSessionDrawings(),
          savedAt,
        });
        setSavedSimulations((current) => [
          {
            sessionId,
            instruments: participants,
            instrument: {
              id: simulationInstrument.id,
              ticker: simulationInstrument.ticker,
              datasetId: simulationInstrument.datasetId,
            },
            replay: { time: replay.time },
            savedAt,
          },
          ...current.filter((saved) => saved.sessionId !== sessionId),
        ]);
      }
      trading.detach();
      simulation.destroy();
      setSimulation(undefined);
      setTrading(undefined);
      return true;
    } catch (cause) {
      setSessionError(
        cause instanceof Error
          ? cause.message
          : 'Не удалось сохранить симуляцию. Она остаётся на паузе.',
      );
      return false;
    } finally {
      sessionOperation.current = false;
      setSessionBusy(false);
    }
  }

  async function navigate(
    nextPage: typeof page,
    instrumentId = selectedId,
  ): Promise<void> {
    if (
      sessionOperation.current ||
      (nextPage === page && instrumentId === selectedId)
    )
      return;
    if (
      nextPage === 'chart' &&
      trading &&
      instrumentId &&
      inSession(instrumentId)
    ) {
      trading.selectInstrument(instrumentId);
      setSelectedId(instrumentId);
      return;
    }
    if (simulation && !(await suspendSimulation())) return;
    setSelectedId(instrumentId);
    setPage(nextPage);
  }

  async function resumeSimulation(
    sessionId: string,
    confirmedRecovery?: SessionRecovery,
  ): Promise<void> {
    if (sessionOperation.current)
      throw new Error('Дождитесь завершения операции с симуляцией.');
    if (
      simulation &&
      trading?.getSnapshot().sessionId === sessionId &&
      !trading.getSnapshot().finished
    ) {
      simulation.pause();
      setSelectedId(
        trading.getSnapshot().activeInstrumentId ?? simulationInstrument?.id,
      );
      setPage('chart');
      return;
    }
    if (simulation && !(await suspendSimulation()))
      throw new Error(
        'Не удалось сохранить текущую симуляцию перед переключением.',
      );
    sessionOperation.current = true;
    setSessionBusy(true);
    setSessionError(undefined);
    let next: SimulationEngine | undefined;
    try {
      const [stored, session, items] = await Promise.all([
        tradingHistory.getSavedSimulation(sessionId),
        tradingHistory.getSession(sessionId),
        marketRepository.listInstruments(),
      ]);
      if (!session || session.endedAt !== undefined)
        throw new Error('Сессия завершена или больше не доступна.');
      let saved = stored;
      if (!saved) {
        const candidate = confirmedRecovery
          ? await tradingHistory.recoverSession(sessionId, confirmedRecovery)
          : await tradingHistory.previewRecovery(sessionId);
        if (!confirmedRecovery && candidate.source === 'history') {
          setRecoveryError(undefined);
          setRecovery(candidate);
          return;
        }
        saved = candidate.saved;
      }
      const participants = saved.instruments ?? [saved.instrument];
      const currentInstruments = participants.map((participant) => {
        const item = items.find((item) => item.id === participant.id);
        if (!item || item.datasetId !== participant.datasetId)
          throw new Error(
            `Не удалось продолжить симуляцию. Инструмент ${participant.ticker} удалён или его CSV был заменён.`,
          );
        return item;
      });
      if (saved.instruments)
        validateSimulationInstruments(saved.settings, participants);
      else validateSimulationSettings(saved.settings, saved.instrument);
      if (saved.trading.snapshot.currentTime !== saved.replay.time)
        throw new Error(
          'Сохранённые время симуляции и состояние торговли не совпадают.',
        );
      saved = await hydrateRestoredTradingQuote(saved, marketRepository);
      next = SimulationEngine.restore(
        saved.instruments ?? saved.instrument.datasetId,
        saved.settings,
        marketRepository,
        saved.replay,
      );
      const nextTrading = TradingEngine.restore(
        session,
        saved.instrument,
        tradingHistory,
        saved.trading,
      );
      const settingsByInstrument = configureTrading(
        nextTrading,
        currentInstruments,
        saved,
      );
      // Prepare the actual replay page before consuming the saved state.
      await next.start();
      if (next.getSnapshot().status === 'error')
        throw new Error(
          next.getSnapshot().error ?? 'Не удалось прочитать CSV.',
        );
      await tradingHistory.claimSavedSimulation(sessionId, saved.savedAt);
      nextTrading.connect(next);
      setInstruments(items);
      setSelectedId(
        saved.trading.snapshot.activeInstrumentId ?? saved.instrument.id,
      );
      setTimeframe(saved.timeframe);
      setTradeInputs(settingsByInstrument);
      setDrawingSeed(saved.drawings);
      setSimulationInstrument(saved.instrument);
      setTrading(nextTrading);
      setSimulation(next);
      setPage('chart');
      setRecovery(undefined);
    } catch (cause) {
      next?.destroy();
      throw cause;
    } finally {
      sessionOperation.current = false;
      setSessionBusy(false);
    }
  }

  async function confirmRecovery(): Promise<void> {
    if (!recovery || sessionOperation.current) return;
    setRecoveryError(undefined);
    try {
      await resumeSimulation(recovery.saved.sessionId, recovery);
    } catch (cause) {
      setRecoveryError(
        cause instanceof Error
          ? cause.message
          : 'Не удалось восстановить симуляцию.',
      );
    }
  }

  function resumeFromHeader(sessionId: string) {
    void resumeSimulation(sessionId).catch((cause: unknown) => {
      setSessionError(
        cause instanceof Error
          ? cause.message
          : 'Не удалось продолжить симуляцию.',
      );
    });
  }

  async function stopSessionBeforeDelete(sessionId: string): Promise<void> {
    if (trading?.getSnapshot().sessionId !== sessionId) return;
    simulation?.pause();
    const time = simulation?.getSnapshot().time;
    await trading.finish(time);
    const persistenceError = trading.getSnapshot().error;
    if (persistenceError) throw new Error(persistenceError);
    simulation?.destroy();
    setSimulation(undefined);
    setTrading(undefined);
  }

  async function deleteTrade(trade: ClosedTrade): Promise<void> {
    if (sessionOperation.current)
      throw new Error('Дождитесь завершения текущей операции с сессией.');
    sessionOperation.current = true;
    setSessionBusy(true);
    try {
      if (trading?.getSnapshot().sessionId === trade.sessionId)
        await trading.deleteClosedTrade(trade.id);
      else await tradingHistory.deleteClosedTrade(trade.sessionId, trade.id);
    } finally {
      sessionOperation.current = false;
      setSessionBusy(false);
    }
  }

  const refresh = useCallback(async (preferredId?: string) => {
    const items = await marketRepository.listInstruments();
    setInstruments(items);
    setSelectedId(
      (current) =>
        preferredId ??
        (items.some((item) => item.id === current) ? current : items[0]?.id),
    );
  }, []);

  useEffect(() => {
    let active = true;
    marketRepository
      .listInstruments()
      .then((items) => {
        if (active) {
          setInstruments(items);
          setSelectedId(items[0]?.id);
        }
      })
      .catch((cause: unknown) => {
        if (active)
          setError(
            cause instanceof Error
              ? cause.message
              : 'Не удалось открыть локальную историю.',
          );
      })
      .finally(() => {
        if (active) setLoading(false);
      });
    return () => {
      active = false;
    };
  }, []);

  function openImport(instrument?: Instrument) {
    setEditingInstrument(instrument);
    setDialogOpen(true);
  }

  function removeInstrument(id: string) {
    setInstruments((current) => current.filter((item) => item.id !== id));
    setSelectedId((current) =>
      current === id ? instruments.find((item) => item.id !== id)?.id : current,
    );
  }

  async function retry() {
    setLoading(true);
    setError(undefined);
    try {
      await refresh();
    } catch (cause) {
      setError(
        cause instanceof Error
          ? cause.message
          : 'Не удалось открыть локальную историю.',
      );
    } finally {
      setLoading(false);
    }
  }

  return (
    <div className="terminal-app">
      <div className="workspace" inert={sessionBusy} aria-busy={sessionBusy}>
        <aside className="sidebar" aria-label="Инструменты">
          <a
            className="brand sidebar-brand"
            href="/"
            aria-label="Terminal — главная"
            onClick={(event) => {
              if (
                event.button !== 0 ||
                event.ctrlKey ||
                event.metaKey ||
                event.shiftKey ||
                event.altKey
              )
                return;
              event.preventDefault();
              void navigate('chart');
            }}
          >
            <span className="brand-mark">
              <ChartCandlestick size={18} strokeWidth={1.7} />
            </span>
            <span>
              terminal<span className="brand-period">.</span>
            </span>
          </a>
          <div className="sidebar-heading">
            <span>Инструменты</span>
            <span className="instrument-count">
              {instruments.length.toString().padStart(2, '0')}
            </span>
          </div>
          <Button
            className="sidebar-import"
            variant="outline"
            size="sm"
            onClick={() => openImport()}
            disabled={loading || Boolean(error)}
          >
            <Plus size={15} />
            <span>Добавить инструмент</span>
          </Button>
          <div className="sidebar-list">
            {loading ? (
              <div className="sidebar-message">
                <LoaderCircle size={16} className="animate-spin" />
                <span>Загрузка…</span>
              </div>
            ) : instruments.length === 0 ? (
              <div className="sidebar-empty">
                <Database size={20} strokeWidth={1.3} />
                <p>Здесь появятся ваши инструменты</p>
              </div>
            ) : (
              <ul>
                {instruments.map((instrument) => (
                  <li
                    key={instrument.id}
                    className={`instrument-row ${instrument.id === selectedId ? 'is-active' : ''}`}
                  >
                    <button
                      type="button"
                      className="instrument-select"
                      onClick={() => void navigate('chart', instrument.id)}
                      aria-current={
                        instrument.id === selectedId ? 'true' : undefined
                      }
                    >
                      <span className="instrument-icon">
                        {inSession(instrument.id) ? (
                          <Play
                            size={13}
                            fill="currentColor"
                            aria-label="В симуляции"
                          />
                        ) : (
                          <ChartCandlestick size={15} strokeWidth={1.5} />
                        )}
                      </span>
                      <span className="instrument-copy">
                        <strong>{instrument.ticker}</strong>
                        <span>
                          {numberFormat.format(instrument.rowCount)} строк
                        </span>
                      </span>
                    </button>
                    <Button
                      className="instrument-edit"
                      variant="ghost"
                      size="icon-xs"
                      aria-label={`Редактировать ${instrument.ticker}`}
                      title="Редактировать инструмент"
                      disabled={inSession(instrument.id)}
                      onClick={() => openImport(instrument)}
                    >
                      <Pencil size={13} />
                    </Button>
                    <Button
                      className="instrument-delete"
                      variant="ghost"
                      size="icon-xs"
                      aria-label={`Удалить ${instrument.ticker}`}
                      title="Удалить инструмент"
                      disabled={inSession(instrument.id)}
                      onClick={() => setDeletingInstrument(instrument)}
                    >
                      <Trash2 size={13} />
                    </Button>
                  </li>
                ))}
              </ul>
            )}
          </div>
          <button
            type="button"
            className={`sidebar-history-link ${page === 'sessions' ? 'is-active' : ''}`}
            aria-current={page === 'sessions' ? 'page' : undefined}
            onClick={() => void navigate('sessions')}
            disabled={sessionBusy}
          >
            <History size={15} strokeWidth={1.5} />
            <span>Торговые сессии</span>
          </button>
          <div className="sidebar-footer">
            {isCloudMode() ? (
              <Database size={15} strokeWidth={1.5} />
            ) : (
              <HardDrive size={15} strokeWidth={1.5} />
            )}
            <div>
              <strong>
                {isCloudMode() ? 'Личное облако' : 'На этом устройстве'}
              </strong>
              <span>
                {isCloudMode()
                  ? 'Данные доступны с любого устройства'
                  : 'История читается с диска'}
              </span>
            </div>
          </div>
          {footerActions}
        </aside>
        <main className="main-panel">
          {sessionError && (
            <p className="form-error mx-4 my-2" role="alert">
              {sessionError}
            </p>
          )}
          {page === 'sessions' ? (
            <TradingSessionsPage
              onBack={() => void navigate('chart')}
              onBeforeDelete={stopSessionBeforeDelete}
              onDeleteTrade={deleteTrade}
              savedSimulations={savedSimulations}
              activeSessionId={trading?.getSnapshot().sessionId}
              onResume={resumeSimulation}
              resumeDisabled={sessionBusy}
            />
          ) : (
            <>
              <div className="chart-header">
                <div className="chart-heading">
                  <h1>
                    {selected?.ticker ?? 'Графики'}
                    {selected && <span className="chart-type-label">OHLC</span>}
                  </h1>
                  {selected &&
                    (activeSimulation ? (
                      <>
                        <SimulationControls
                          engine={activeSimulation}
                          restoreSpeed={restoreSpeed}
                          onStop={() => void stopSimulation()}
                          onSuspend={() => void suspendSimulation()}
                          busy={sessionBusy}
                        />
                        {activeTrading && inputs && (
                          <TradingControls
                            key={selected.id}
                            engine={activeTrading}
                            inputs={inputs}
                            onChange={updateTradeInput}
                          />
                        )}
                      </>
                    ) : (
                      <>
                        <Button
                          type="button"
                          size="sm"
                          variant="outline"
                          className="simulation-start"
                          onClick={() => setSimulationDialogOpen(true)}
                        >
                          <Play className="size-3.5" /> Начать симуляцию
                        </Button>
                        {savedForInstrument && (
                          <Button
                            type="button"
                            size="sm"
                            variant="outline"
                            onClick={() =>
                              resumeFromHeader(savedForInstrument.sessionId)
                            }
                            disabled={sessionBusy}
                          >
                            <Play className="size-3.5" /> Продолжить сохранённую
                          </Button>
                        )}
                      </>
                    ))}
                </div>
                {selected ? (
                  <div className="chart-header-tools">
                    <fieldset
                      className="timeframe-group"
                      aria-label="Таймфрейм"
                    >
                      {TIMEFRAMES.map((item) => (
                        <Button
                          key={item}
                          variant="ghost"
                          size="sm"
                          aria-pressed={item === timeframe}
                          className={`timeframe-button ${item === timeframe ? 'is-selected' : ''}`}
                          onClick={() => setTimeframe(item)}
                        >
                          {item}
                        </Button>
                      ))}
                    </fieldset>
                    <ChartTimeZoneSelect
                      value={timeZone}
                      onChange={setTimeZone}
                    />
                  </div>
                ) : (
                  <span className="history-badge">
                    <span />
                    Исторические данные
                  </span>
                )}
              </div>
              <div className="chart-content">
                {loading ? (
                  <div className="center-state">
                    <LoaderCircle size={24} className="animate-spin" />
                    <p>Открываем рабочее пространство…</p>
                  </div>
                ) : error ? (
                  <div className="center-state error-state">
                    <Database size={28} strokeWidth={1.3} />
                    <h2>История недоступна</h2>
                    <p role="alert">{error}</p>
                    <Button variant="outline" onClick={() => void retry()}>
                      <RefreshCw size={15} />
                      Попробовать снова
                    </Button>
                  </div>
                ) : selected ? (
                  <MarketChart
                    ref={chart}
                    zoom={chartZoom}
                    key={`${selected.id}:${selected.datasetId}`}
                    instrument={selected}
                    timeframe={timeframe}
                    timeZone={timeZone}
                    repository={chartRepository}
                    simulation={activeSimulation}
                    trading={activeTrading}
                    tradeVolume={Number(tradeVolume)}
                  />
                ) : (
                  <div className="empty-workspace">
                    <div className="empty-chart-art" aria-hidden="true">
                      <div className="art-grid" />
                      <svg viewBox="0 0 280 112" fill="none" aria-hidden="true">
                        <path
                          d="M25 72V103M25 78V93M55 42V91M55 51V78M85 55V90M85 62V81M115 27V72M115 35V58M145 45V78M145 52V68M175 18V62M175 26V49M205 9V48M205 17V35M235 21V58M235 28V48"
                          stroke="currentColor"
                          strokeWidth="1"
                        />
                        <path
                          d="M19 78H31V93H19ZM79 62H91V81H79ZM139 52H151V68H139ZM229 28H241V48H229Z"
                          fill="currentColor"
                        />
                        <path
                          d="M49 51H61V78H49ZM109 35H121V58H109ZM169 26H181V49H169ZM199 17H211V35H199Z"
                          fill="white"
                          stroke="currentColor"
                        />
                      </svg>
                      <span className="art-corner">OHLC / UTC</span>
                    </div>
                    <div className="empty-copy">
                      <span className="eyebrow">ВАШ РЫНОК. ВАША ИСТОРИЯ.</span>
                      <h2>Всё начинается с графика</h2>
                      <p>
                        {isCloudMode()
                          ? 'Добавьте инструмент и загрузите CSV в облако.'
                          : 'Добавьте инструмент и подключите CSV с диска.'}
                      </p>
                    </div>
                    <Button
                      className="empty-import"
                      onClick={() => openImport()}
                    >
                      <Plus size={16} />
                      Добавить инструмент
                      <ArrowUpRight size={15} className="empty-arrow" />
                    </Button>
                  </div>
                )}
              </div>
              <footer className="chart-footer">
                <div className="footer-left">
                  <span className="footer-status-dot" />
                  <span>
                    {selected
                      ? activeSimulation
                        ? 'Симуляция'
                        : 'История загружена'
                      : ''}
                  </span>
                  {selected && (
                    <span className="footer-file" title={selected.fileName}>
                      {selected.fileName}
                    </span>
                  )}
                </div>
                <div className="footer-right">
                  <a
                    href="https://www.tradingview.com/"
                    target="_blank"
                    rel="noreferrer"
                    title="TradingView Lightweight Charts™ — Copyright (с) 2025 TradingView, Inc."
                  >
                    © 2025 TradingView, Inc.
                  </a>
                  {selected && (
                    <span className="footer-date-range">
                      {dateRange(selected, dateFormat)}
                    </span>
                  )}
                  <span className="utc-badge">
                    {timeZone.replaceAll('_', ' ')}
                  </span>
                </div>
              </footer>
            </>
          )}
        </main>
      </div>
      <SimulationRecoveryDialog
        recovery={recovery}
        busy={sessionBusy}
        error={recoveryError}
        onClose={() => setRecovery(undefined)}
        onConfirm={() => void confirmRecovery()}
      />
      <TradeReviewDialog engine={trading} simulation={simulation} />
      <InstrumentDialog
        open={dialogOpen}
        onOpenChange={setDialogOpen}
        instrument={editingInstrument}
        repository={marketRepository}
        onSaved={(id) => refresh(simulation?.instruments ? selectedId : id)}
      />
      {selected && (
        <SimulationDialog
          key={selected.datasetId}
          open={simulationDialogOpen && !activeSimulation}
          instrument={selected}
          instruments={instruments}
          repository={marketRepository}
          onOpenChange={setSimulationDialogOpen}
          onStart={startSimulation}
        />
      )}
      {deletingInstrument && (
        <DeleteInstrumentDialog
          key={deletingInstrument.id}
          instrument={deletingInstrument}
          repository={marketRepository}
          onClose={() => setDeletingInstrument(undefined)}
          onDeleted={removeInstrument}
        />
      )}
    </div>
  );
}
