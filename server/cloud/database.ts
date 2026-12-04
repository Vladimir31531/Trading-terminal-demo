import { SQL, type TLSOptions } from 'bun';
import { postgresConfig } from './connection';

let database: SQL | undefined;

export function getDatabase(): SQL {
  if (database) return database;
  const config = postgresConfig();
  const options = {
    max: 4,
    idleTimeout: 20,
    connectionTimeout: 15,
  };
  database = config.connectionString
    ? new SQL(config.connectionString, options)
    : new SQL({
        ...options,
        adapter: 'postgres',
        hostname: config.host,
        port: config.port,
        username: config.user,
        database: config.database,
        password: config.password,
        tls: config.ssl as TLSOptions,
      });
  return database;
}
