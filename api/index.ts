export default {
  async fetch(request: Request): Promise<Response> {
    try {
      const { cloudFetch } = await import(
        '../server/cloud/runtime.generated.mjs'
      );
      return await cloudFetch(request);
    } catch (cause) {
      const error = cause as { name?: string; message?: string } | null;
      console.error('Cloud bootstrap failed', {
        name: error?.name,
        message: error?.message ?? String(cause),
      });
      return Response.json(
        { error: 'Не удалось запустить сервер приложения.' },
        { status: 500, headers: { 'Cache-Control': 'no-store' } },
      );
    }
  },
};
