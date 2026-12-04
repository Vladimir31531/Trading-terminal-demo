import { SQL, type TLSOptions } from 'bun';
import { postgresConfig } from './connection';

let database: SQL | undefined;

export function getDatabase(): SQL {
  if (database) return database;
  const config = postgresConfig();
  const options = {
    max: 4,
    idleTimeout: 20,
    connectionTimeout: (config.connectionTimeoutMillis ?? 15_000) / 1000,
  };
  database = config.connectionString
    ? new SQL(config.connectionString, options)
    : new SQL({
        ...options,
        adapter: 'postgres',
        // Bun 1.3 reads the required SSL mode from the connection URL.
        url: `postgres://${config.host}:${config.port}?sslmode=verify-full`,
        hostname: config.host,
        port: config.port,
        username: config.user,
        database: config.database,
        password: config.password,
        tls: { ...(config.ssl as TLSOptions), serverName: config.host },
      });
  return database;
}
