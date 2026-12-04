import {
  afterAll,
  afterEach,
  beforeEach,
  describe,
  expect,
  spyOn,
  test,
} from 'bun:test';
import * as oidc from '@vercel/functions/oidc';
import { postgresConfig } from '../server/cloud/connection';

const generic = {
  PGHOST: 'generic.example.invalid',
  PGPORT: '5432',
  PGUSER: 'generic_user',
  PGDATABASE: 'generic_database',
  AWS_REGION: 'us-east-1',
  AWS_ROLE_ARN: 'arn:aws:iam::123456789012:role/generic',
};
const selected = {
  PGHOST: 'selected.example.invalid',
  PGPORT: '5433',
  PGUSER: 'selected_user',
  PGDATABASE: 'selected_database',
  AWS_REGION: 'eu-central-1',
  AWS_ROLE_ARN: 'arn:aws:iam::123456789012:role/selected',
};
const environmentNames = [
  'DATABASE_URL',
  ...Object.keys(generic),
  ...Object.keys(generic).map((name) => `DATABASE_${name}`),
];
const originalEnvironment = new Map(
  environmentNames.map((name) => [name, process.env[name]]),
);
const credentialsProvider = spyOn(oidc, 'awsCredentialsProvider');

beforeEach(() => {
  for (const name of environmentNames) delete process.env[name];
  credentialsProvider.mockImplementation(() => async () => {
    throw new Error('Configuration must not request AWS credentials.');
  });
});

afterEach(() => {
  credentialsProvider.mockClear();
  for (const [name, value] of originalEnvironment) {
    if (value === undefined) delete process.env[name];
    else process.env[name] = value;
  }
});

afterAll(() => credentialsProvider.mockRestore());

describe('PostgreSQL connection configuration', () => {
  test('prefers all DATABASE_ parameters over generic runtime parameters', () => {
    Object.assign(process.env, generic);
    for (const [name, value] of Object.entries(selected))
      process.env[`DATABASE_${name}`] = value;

    const config = postgresConfig();

    expect(config).toMatchObject({
      host: selected.PGHOST,
      port: Number(selected.PGPORT),
      user: selected.PGUSER,
      database: selected.PGDATABASE,
      connectionTimeoutMillis: 60_000,
      ssl: { rejectUnauthorized: true },
    });
    expect(typeof config.password).toBe('function');
    expect(credentialsProvider).toHaveBeenCalledWith({
      roleArn: selected.AWS_ROLE_ARN,
      clientConfig: { region: selected.AWS_REGION },
    });
  });

  test('supports generic parameters when DATABASE_ parameters are absent', () => {
    Object.assign(process.env, generic);

    expect(postgresConfig()).toMatchObject({
      host: generic.PGHOST,
      port: Number(generic.PGPORT),
      user: generic.PGUSER,
      database: generic.PGDATABASE,
    });
    expect(credentialsProvider).toHaveBeenCalledWith({
      roleArn: generic.AWS_ROLE_ARN,
      clientConfig: { region: generic.AWS_REGION },
    });
  });

  test('keeps DATABASE_URL ahead of both sets of IAM parameters', () => {
    Object.assign(process.env, generic);
    for (const [name, value] of Object.entries(selected))
      process.env[`DATABASE_${name}`] = value;
    process.env.DATABASE_URL = 'postgresql://localhost/url_database';

    expect(postgresConfig()).toEqual({
      connectionString: 'postgresql://localhost/url_database',
    });
    expect(credentialsProvider).not.toHaveBeenCalled();
  });
});
