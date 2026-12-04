import { readdir } from 'node:fs/promises';
import { join } from 'node:path';
import { getMigrations } from 'better-auth/db/migration';
import { Client } from 'pg';
import { createAuth, ownerEmail } from './auth';
import { postgresConfig } from './connection';
import { getDatabase } from './database';

export async function migrateDatabase(): Promise<void> {
  const database = getDatabase();
  const directory = join(import.meta.dir, 'migrations');
  await database`CREATE TABLE IF NOT EXISTS terminal_migrations (
    name text PRIMARY KEY, applied_at timestamptz NOT NULL DEFAULT now()
  )`;
  const files = (await readdir(directory))
    .filter((file) => file.endsWith('.sql'))
    .sort();
  await database.begin(async (tx) => {
    await tx`SELECT pg_advisory_xact_lock(890402417)`;
    for (const file of files) {
      const [applied] =
        await tx`SELECT name FROM terminal_migrations WHERE name = ${file}`;
      if (applied) continue;
      await tx.unsafe(await Bun.file(join(directory, file)).text());
      await tx`INSERT INTO terminal_migrations (name) VALUES (${file})`;
    }
  });
  const auth = createAuth(true);
  const migration = await getMigrations(auth.options);
  await migration.runMigrations();
  const [existing] =
    await database`SELECT id FROM "user" WHERE email = ${ownerEmail}`;
  if (!existing) {
    const password = process.env.INITIAL_OWNER_PASSWORD;
    if (!password)
      throw new Error(
        'Для первого запуска укажите INITIAL_OWNER_PASSWORD (не менее 12 символов).',
      );
    await auth.api.signUpEmail({
      body: { email: ownerEmail, password, name: 'Владелец' },
    });
  }
}

if (import.meta.main) {
  if (process.env.VERCEL) {
    let stage = 'iam';
    const started = Date.now();
    try {
      const config = postgresConfig();
      console.log('[DEBUG-db] start', {
        hasOidc: Boolean(process.env.VERCEL_OIDC_TOKEN),
        mode: config.connectionString ? 'url' : 'iam',
        host: config.host,
      });
      if (typeof config.password === 'function') await config.password();
      console.log('[DEBUG-db] IAM token ready');
      stage = 'pg';
      const client = new Client({ ...config, connectionTimeoutMillis: 60_000 });
      try {
        await client.connect();
        await client.query('SELECT 1');
        console.log('[DEBUG-db] pg connection ready', {
          elapsed: Date.now() - started,
        });
      } finally {
        await client.end();
      }
      console.log('[DEBUG-db] starting Bun.SQL migrations');
    } catch (cause) {
      const error = cause as { name?: string; code?: string; message?: string };
      console.error('[DEBUG-db] connection failed', {
        stage,
        name: error.name,
        code: error.code,
        elapsed: Date.now() - started,
        message: error.message
          ?.replace(/https?:\/\/\S+/g, '<url>')
          .replace(
            /eyJ[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+/g,
            '<token>',
          )
          .slice(0, 240),
      });
      process.exit(1);
    }
  }
  await migrateDatabase();
  console.log('Схема PostgreSQL и личный аккаунт готовы.');
  await getDatabase().close();
  process.exit(0);
}
