import type { SQL } from 'bun';
import { TIMEFRAMES, type Timeframe } from '../../src/domain/market';
import { HttpError } from '../http-error';
import { getAuth, ownerEmail } from './auth';
import { getDatabase } from './database';
import { PostgresMarketStore } from './market-store';
import { handleHistory } from './trading-store';

function json(value: unknown, status = 200) {
  return Response.json(value, {
    status,
    headers: { 'Cache-Control': 'no-store' },
  });
}

async function readBody(request: Request): Promise<Record<string, unknown>> {
  const raw = await request.text();
  if (Buffer.byteLength(raw) > 2 * 1024 * 1024)
    throw new HttpError(413, 'Отправьте данные меньшими порциями.');
  const data: unknown = (() => {
    try {
      return JSON.parse(raw);
    } catch {
      return null;
    }
  })();
  if (!data || typeof data !== 'object' || Array.isArray(data))
    throw new HttpError(400, 'Ожидается JSON-объект.');
  return data as Record<string, unknown>;
}

function numberParam(value: string | null): number | undefined {
  if (value === null) return;
  const result = Number(value);
  if (!value.trim() || !Number.isFinite(result))
    throw new HttpError(400, 'Некорректное число в запросе.');
  return result;
}

function instrumentValues(values: unknown, label: string) {
  if (values === undefined) return {};
  if (!values || typeof values !== 'object' || Array.isArray(values))
    throw new HttpError(400, 'Некорректные настройки инструментов.');
  for (const [key, value] of Object.entries(values)) {
    if (
      !key ||
      typeof value !== 'string' ||
      !Number.isFinite(Number(value)) ||
      Number(value) <= 0
    )
      throw new HttpError(400, `${label} — число больше нуля.`);
  }
  return values;
}

async function preferences(request: Request, sql: SQL, owner: string) {
  if (request.method === 'PUT') {
    const data = await readBody(request);
    if (data.timeZone !== undefined) {
      if (typeof data.timeZone !== 'string')
        throw new HttpError(400, 'Некорректный часовой пояс.');
      try {
        new Intl.DateTimeFormat('en', { timeZone: data.timeZone });
      } catch {
        throw new HttpError(400, 'Некорректный часовой пояс.');
      }
    }
    const values = instrumentValues(data.pointValues, 'Цена пункта');
    const volumes = instrumentValues(data.tradeVolumes, 'Объём сделки');
    await sql`INSERT INTO terminal_preferences (owner_id, time_zone, point_values, trade_volumes)
      VALUES (${owner}, ${data.timeZone ?? 'Europe/Chisinau'}, ${values}::jsonb, ${volumes}::jsonb)
      ON CONFLICT (owner_id) DO UPDATE SET
        time_zone = CASE WHEN ${data.timeZone !== undefined} THEN EXCLUDED.time_zone ELSE terminal_preferences.time_zone END,
        point_values = terminal_preferences.point_values || EXCLUDED.point_values,
        trade_volumes = terminal_preferences.trade_volumes || EXCLUDED.trade_volumes`;
  } else if (request.method !== 'GET')
    throw new HttpError(405, 'Метод не поддерживается.');
  const [row] =
    await sql`SELECT time_zone, point_values, trade_volumes FROM terminal_preferences WHERE owner_id = ${owner}`;
  return json({
    timeZone: row?.time_zone ?? 'Europe/Chisinau',
    pointValues: row?.point_values ?? {},
    tradeVolumes: row?.trade_volumes ?? {},
  });
}

export async function cloudFetch(request: Request): Promise<Response> {
  try {
    const url = new URL(request.url);
    const path = url.pathname;
    if (path === '/api/health')
      return json({ app: 'terminal-demo', mode: 'cloud', ready: true });
    if (request.method !== 'GET' && request.method !== 'HEAD') {
      const origin = request.headers.get('origin');
      if (origin && origin !== url.origin && origin !== process.env.APP_URL)
        throw new HttpError(403, 'Запрос с другого сайта запрещён.');
      const length = Number(request.headers.get('content-length') ?? 0);
      if (length > 3 * 1024 * 1024)
        throw new HttpError(413, 'Отправьте данные меньшими порциями.');
    }
    const auth = getAuth();
    if (path.startsWith('/api/auth/')) return auth.handler(request);
    const session = await auth.api.getSession({ headers: request.headers });
    if (path === '/api/config')
      return json({
        mode: 'cloud',
        appOrigin: new URL(process.env.APP_URL as string).origin,
        authenticated: Boolean(session),
        email: session?.user.email,
      });
    if (!session) throw new HttpError(401, 'Войдите в личное приложение.');
    if (session.user.email !== ownerEmail)
      throw new HttpError(403, 'Доступ разрешён только владельцу.');
    if (
      !['GET', 'HEAD'].includes(request.method) &&
      request.headers.get('X-Terminal-Client') !== 'web'
    )
      throw new HttpError(403, 'Некорректный источник запроса.');
    const owner = session.user.id;
    const sql = getDatabase();
    if (path.startsWith('/api/history'))
      return await handleHistory(request, sql, owner);
    if (path === '/api/preferences')
      return await preferences(request, sql, owner);
    const market = new PostgresMarketStore(sql, owner);
    if (path === '/api/instruments' && request.method === 'GET')
      return json(await market.listInstruments());
    const instrument = /^\/api\/instruments\/([^/]+)$/.exec(path);
    if (instrument) {
      const id = decodeURIComponent(instrument[1]);
      if (request.method === 'DELETE') {
        await market.deleteInstrument(id);
        return json(null);
      }
      if (request.method === 'PATCH') {
        const input = await readBody(request);
        return json(
          await market.updateInstrument(
            id,
            input.ticker as string,
            input.pointSize as number,
          ),
        );
      }
    }
    if (path === '/api/imports' && request.method === 'POST') {
      const input = await readBody(request);
      return json(
        await market.beginImport(
          input as unknown as Parameters<PostgresMarketStore['beginImport']>[0],
        ),
      );
    }
    const importing = /^\/api\/imports\/([^/]+)(?:\/(chunks|complete))?$/.exec(
      path,
    );
    if (importing) {
      const id = decodeURIComponent(importing[1]);
      if (request.method === 'GET' && !importing[2])
        return json(await market.getImportState(id));
      if (request.method === 'DELETE' && !importing[2]) {
        await market.cancelImport(id);
        return json(null);
      }
      if (request.method === 'POST' && importing[2] === 'complete')
        return json(await market.finishImport(id));
      if (request.method === 'POST' && importing[2] === 'chunks') {
        const input = await readBody(request);
        return json(
          await market.appendImport(
            id,
            input.sequence as number,
            input.candles as Parameters<PostgresMarketStore['appendImport']>[2],
          ),
        );
      }
    }
    if (
      request.method === 'GET' &&
      ['/api/candles', '/api/seconds'].includes(path)
    ) {
      const q = url.searchParams;
      const dataset = q.get('datasetId') ?? '';
      if (path === '/api/seconds')
        return json(
          await market.loadSeconds(
            dataset,
            numberParam(q.get('from')) ?? Number.NaN,
            numberParam(q.get('through')) ?? Number.NaN,
            numberParam(q.get('after')),
            numberParam(q.get('limit')),
          ),
        );
      const timeframe = q.get('timeframe');
      if (!TIMEFRAMES.includes(timeframe as Timeframe))
        throw new HttpError(400, 'Неизвестный таймфрейм.');
      return json(
        await market.loadCandles(
          dataset,
          timeframe as Timeframe,
          numberParam(q.get('before')),
          numberParam(q.get('limit')),
          numberParam(q.get('after')),
          numberParam(q.get('asOf')),
        ),
      );
    }
    const drawing = /^\/api\/drawings\/([^/]+)$/.exec(path);
    if (drawing) {
      const id = decodeURIComponent(drawing[1]);
      if (request.method === 'GET')
        return json({ json: await market.loadDrawings(id) });
      if (request.method === 'PUT') {
        const input = await readBody(request);
        if (typeof input.json !== 'string')
          throw new HttpError(400, 'Некорректные рисунки.');
        await market.saveDrawings(id, input.json);
        return json(null);
      }
    }
    throw new HttpError(404, 'Маршрут не найден.');
  } catch (cause) {
    if (cause instanceof URIError)
      return json({ message: 'Некорректный адрес запроса.' }, 400);
    if (cause instanceof HttpError)
      return json({ message: cause.message }, cause.status);
    const requestId = crypto.randomUUID();
    console.error('Cloud request failed', {
      requestId,
      error: cause instanceof Error ? cause.name : 'UnknownError',
    });
    return json(
      { message: `Не удалось выполнить запрос. Код: ${requestId}` },
      500,
    );
  }
}
