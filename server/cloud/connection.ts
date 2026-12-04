import { readFileSync } from 'node:fs';
import { rootCertificates } from 'node:tls';
import { Signer } from '@aws-sdk/rds-signer';
import { attachDatabasePool } from '@vercel/functions';
import { awsCredentialsProvider } from '@vercel/functions/oidc';
import { Pool, type PoolConfig } from 'pg';

function required(name: string): string {
  const value = process.env[`DATABASE_${name}`] ?? process.env[name];
  if (!value) throw new Error(`Не настроена ${name}.`);
  return value;
}

export function hasPostgresConfiguration(): boolean {
  return Boolean(
    process.env.DATABASE_URL ||
      process.env.PGHOST ||
      process.env.DATABASE_PGHOST,
  );
}

export function postgresConfig(): PoolConfig {
  if (process.env.DATABASE_URL)
    return { connectionString: process.env.DATABASE_URL };
  const host = required('PGHOST');
  const user = required('PGUSER');
  const port = Number(required('PGPORT'));
  const region = required('AWS_REGION');
  const signer = new Signer({
    hostname: host,
    username: user,
    port,
    region,
    credentials: awsCredentialsProvider({
      roleArn: required('AWS_ROLE_ARN'),
      clientConfig: { region },
    }),
  });
  return {
    host,
    user,
    port,
    database: required('PGDATABASE'),
    connectionTimeoutMillis: 60_000,
    password: () => signer.getAuthToken(),
    ssl: {
      rejectUnauthorized: true,
      ca: [
        ...rootCertificates,
        readFileSync(new URL('./rds-ca.pem', import.meta.url), 'utf8'),
      ],
    },
  };
}

export function createPgPool(): Pool {
  const config = postgresConfig();
  const pool = new Pool({
    ...config,
    max: 3,
    idleTimeoutMillis: 20_000,
    connectionTimeoutMillis: config.connectionTimeoutMillis ?? 15_000,
  });
  if (process.env.VERCEL) attachDatabasePool(pool);
  return pool;
}
