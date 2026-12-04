import { Cloud, Download, LoaderCircle, LogOut, Upload } from 'lucide-react';
import { useEffect, useRef, useState } from 'react';
import App from '../App';
import {
  type RuntimeConfig,
  setRuntimeConfig,
} from '../infrastructure/cloud-api';
import { initializeCloudPreferences } from '../infrastructure/cloud-preferences';
import { saveLocalBackup } from '../infrastructure/market-repository';
import { HistoryImportDialog } from './HistoryImportDialog';
import { Button } from './ui/button';
import { Input } from './ui/input';
import { Label } from './ui/label';

export function ApplicationGate() {
  const [config, setConfig] = useState<RuntimeConfig>();
  const [ready, setReady] = useState(false);
  const [password, setPassword] = useState('');
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string>();
  const [revision, setRevision] = useState(0);

  // biome-ignore lint/correctness/useExhaustiveDependencies: revision retries the bootstrap after login or a failed connection.
  useEffect(() => {
    const controller = new AbortController();
    const required = () => {
      setReady(false);
      setConfig({ mode: 'cloud', authenticated: false });
    };
    window.addEventListener('terminal:authentication-required', required);
    void (async () => {
      setError(undefined);
      const response = await fetch('/api/config', {
        signal: controller.signal,
        credentials: 'same-origin',
      });
      if (!response.ok)
        throw new Error('Не удалось загрузить настройки сервера.');
      const runtime = (await response.json()) as RuntimeConfig;
      if (!['local', 'cloud'].includes(runtime.mode))
        throw new Error('Неизвестный режим приложения.');
      if (controller.signal.aborted) return;
      if (
        runtime.mode === 'cloud' &&
        runtime.appOrigin &&
        runtime.appOrigin !== window.location.origin
      ) {
        window.location.replace(runtime.appOrigin);
        return;
      }
      setRuntimeConfig(runtime);
      setConfig(runtime);
      if (runtime.mode === 'cloud' && runtime.authenticated)
        await initializeCloudPreferences();
      if (!controller.signal.aborted)
        setReady(runtime.mode === 'local' || Boolean(runtime.authenticated));
    })().catch((cause: unknown) => {
      if (!controller.signal.aborted)
        setError(
          cause instanceof Error
            ? cause.message
            : 'Не удалось открыть приложение.',
        );
    });
    return () => {
      controller.abort();
      window.removeEventListener('terminal:authentication-required', required);
    };
  }, [revision]);

  async function login(event: React.FormEvent) {
    event.preventDefault();
    setBusy(true);
    setError(undefined);
    try {
      const response = await fetch('/api/auth/sign-in/email', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        credentials: 'same-origin',
        body: JSON.stringify({ email: 'owner@terminal.local', password }),
      });
      if (!response.ok)
        throw new Error(
          response.status === 429
            ? 'Слишком много попыток. Попробуйте через минуту.'
            : 'Не удалось войти. Проверьте пароль.',
        );
      setPassword('');
      setRevision((value) => value + 1);
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : 'Не удалось войти.');
    } finally {
      setBusy(false);
    }
  }

  if (ready && config)
    return (
      <App
        footerActions={<DataTransferTools cloud={config.mode === 'cloud'} />}
      />
    );
  return (
    <main className="grid min-h-dvh place-items-center bg-muted/30 p-6">
      <div className="grid w-full max-w-sm gap-5 rounded-lg border bg-white p-6 shadow-sm">
        <Cloud className="size-6" />
        <h1 className="text-xl font-semibold">Личный торговый терминал</h1>
        {config?.mode === 'cloud' && !config.authenticated ? (
          <form onSubmit={(event) => void login(event)} className="grid gap-4">
            <p className="text-sm text-muted-foreground">
              Войдите, чтобы открыть ваши инструменты и торговые сессии.
            </p>
            <Label htmlFor="owner-password">Пароль</Label>
            <Input
              id="owner-password"
              type="password"
              autoComplete="current-password"
              value={password}
              onChange={(event) => setPassword(event.target.value)}
              required
              disabled={busy}
            />
            <Button disabled={busy}>
              {busy && <LoaderCircle className="size-4 animate-spin" />}Войти
            </Button>
          </form>
        ) : !error ? (
          <p role="status" className="flex gap-2 text-sm">
            <LoaderCircle className="size-4 animate-spin" />
            Подключаемся…
          </p>
        ) : null}
        {error && (
          <p role="alert" className="form-error">
            {error}
          </p>
        )}
        {error && (!config || config.authenticated) && (
          <Button
            variant="outline"
            onClick={() => setRevision((value) => value + 1)}
          >
            Повторить
          </Button>
        )}
      </div>
    </main>
  );
}

function DataTransferTools({ cloud }: { cloud: boolean }) {
  const fileInput = useRef<HTMLInputElement>(null);
  const [busy, setBusy] = useState(false);
  const [status, setStatus] = useState<string>();
  const [importFile, setImportFile] = useState<File | null>(null);
  const [imported, setImported] = useState(false);
  async function transfer() {
    setBusy(true);
    setStatus(undefined);
    try {
      const migration = await import('../infrastructure/legacy-migration');
      const blob = await migration.exportLegacy();
      const path = await saveLocalBackup(blob);
      setStatus(`Копия сохранена: ${path}. Исходные данные сохранены.`);
    } catch (cause) {
      setStatus(
        cause instanceof Error ? cause.message : 'Не удалось перенести данные.',
      );
    } finally {
      setBusy(false);
      if (fileInput.current) fileInput.current.value = '';
    }
  }
  return (
    <div className="mb-3 grid min-w-0 gap-1 text-xs">
      <div className="flex gap-1">
        <Button
          size="xs"
          variant="outline"
          disabled={busy || importFile !== null}
          onClick={() => (cloud ? fileInput.current?.click() : void transfer())}
        >
          {busy ? (
            <LoaderCircle className="size-3 animate-spin" />
          ) : cloud ? (
            <Upload className="size-3" />
          ) : (
            <Download className="size-3" />
          )}
          {cloud ? 'Перенести историю' : 'Экспорт истории'}
        </Button>
        {cloud && (
          <Button
            size="icon-xs"
            variant="ghost"
            aria-label="Выйти"
            title="Выйти"
            disabled={importFile !== null}
            onClick={() =>
              void fetch('/api/auth/sign-out', {
                method: 'POST',
                credentials: 'same-origin',
                headers: { 'Content-Type': 'application/json' },
                body: '{}',
              })
                .then((response) => {
                  if (response.ok) window.location.reload();
                  else setStatus('Не удалось выйти.');
                })
                .catch(() => setStatus('Нет связи с сервером.'))
            }
          >
            <LogOut className="size-3" />
          </Button>
        )}
      </div>
      <input
        hidden
        type="file"
        accept="application/json,.json"
        ref={fileInput}
        onChange={(event) => {
          const file = event.target.files?.[0];
          event.target.value = '';
          if (file) {
            setStatus(undefined);
            setImported(false);
            setImportFile(file);
          }
        }}
      />
      {cloud && (
        <HistoryImportDialog
          file={importFile}
          onClose={() => setImportFile(null)}
          onImported={() => {
            setImported(true);
            setStatus(
              'История импортирована. Продолжить сохранённую симуляцию можно в разделе «Торговые сессии».',
            );
          }}
        />
      )}
      {status && (
        <p role="status" className="break-words">
          {status}
        </p>
      )}
      {imported && (
        <Button
          size="xs"
          variant="outline"
          onClick={() => window.location.reload()}
        >
          Обновить страницу
        </Button>
      )}
    </div>
  );
}
