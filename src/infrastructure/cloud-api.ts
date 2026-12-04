export interface RuntimeConfig {
  mode: 'local' | 'cloud';
  appOrigin?: string;
  authenticated?: boolean;
  email?: string;
}

let runtime: RuntimeConfig = { mode: 'local' };

export function setRuntimeConfig(config: RuntimeConfig): void {
  runtime = config;
}

export function isCloudMode(): boolean {
  return runtime.mode === 'cloud';
}

export async function apiRequest(
  path: string,
  options: RequestInit = {},
  allowedStatuses: readonly number[] = [],
): Promise<Response> {
  const signals = [options.signal, AbortSignal.timeout(60_000)].filter(
    (signal): signal is AbortSignal => signal != null,
  );
  const response = await fetch(path, {
    ...options,
    credentials: 'same-origin',
    signal: AbortSignal.any(signals),
    headers: { ...options.headers, 'X-Terminal-Client': 'web' },
  });
  if (!response.ok && !allowedStatuses.includes(response.status)) {
    const body = (await response.json().catch(() => null)) as {
      message?: string;
    } | null;
    if (response.status === 401)
      window.dispatchEvent(new Event('terminal:authentication-required'));
    throw new Error(body?.message ?? `Ошибка сервера (${response.status}).`);
  }
  return response;
}

export async function getJson<T>(path: string): Promise<T> {
  return (await apiRequest(path)).json() as Promise<T>;
}

export async function postJson<T>(path: string, value: unknown): Promise<T> {
  return (
    await apiRequest(path, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(value),
    })
  ).json() as Promise<T>;
}
