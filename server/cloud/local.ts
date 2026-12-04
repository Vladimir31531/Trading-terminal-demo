import { resolve } from 'node:path';
import { cloudFetch } from './application';

export async function launchCloudLocal(): Promise<void> {
  const port = Number(process.env.TERMINAL_PORT ?? 4001);
  process.env.APP_URL ??= `http://127.0.0.1:${port}`;
  let devOrigin: string | undefined;
  let closeDev: (() => Promise<void>) | undefined;
  if (process.argv.includes('--dev')) {
    const { createRsbuild } = await import('@rsbuild/core');
    const { default: config } = await import('../../rsbuild.config');
    const rsbuild = await createRsbuild({ rsbuildConfig: config });
    const result = await rsbuild.startDevServer();
    devOrigin = `http://127.0.0.1:${process.env.TERMINAL_DEV_PORT ?? 3001}`;
    closeDev = () => result.server.close();
  }
  const server = Bun.serve({
    hostname: '127.0.0.1',
    port,
    reusePort: false,
    maxRequestBodySize: 3 * 1024 * 1024,
    async fetch(request) {
      const url = new URL(request.url);
      if (url.pathname.startsWith('/api/')) return cloudFetch(request);
      if (devOrigin) {
        const target = new URL(devOrigin);
        target.pathname = url.pathname;
        target.search = url.search;
        return fetch(target, request);
      }
      const path =
        url.pathname === '/'
          ? 'index.html'
          : decodeURIComponent(url.pathname).replace(/^\/+/, '');
      const root = resolve('dist');
      const target = resolve(root, path);
      if (!target.startsWith(`${root}\\`) && !target.startsWith(`${root}/`))
        return new Response('Not found', { status: 404 });
      const file = Bun.file(target);
      return (await file.exists())
        ? new Response(file)
        : new Response('Not found', { status: 404 });
    },
  });
  const stop = () => {
    void closeDev?.();
    void server.stop(true);
  };
  process.on('SIGINT', stop);
  process.on('SIGTERM', stop);
  console.log(`Terminal PostgreSQL: http://127.0.0.1:${port}/`);
}
