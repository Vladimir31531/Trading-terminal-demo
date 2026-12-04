import { readdir } from 'node:fs/promises';
import { join } from 'node:path';
import { getMigrations } from 'better-auth/db/migration';
import { createAuth, ownerEmail } from './auth';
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
  await migrateDatabase();
  console.log('Схема PostgreSQL и личный аккаунт готовы.');
  // All writes are committed; ending the CLI also closes its idle TLS sockets.
  process.exit(0);
}
