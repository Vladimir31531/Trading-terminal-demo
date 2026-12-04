import { betterAuth } from 'better-auth';
import { createPgPool, hasPostgresConfiguration } from './connection';

export const ownerEmail = 'owner@terminal.local';
let auth: ReturnType<typeof createAuth> | undefined;

export function createAuth(allowSetup = false) {
  const secret = process.env.BETTER_AUTH_SECRET;
  const baseURL = process.env.APP_URL;
  if (!hasPostgresConfiguration() || !secret || !baseURL)
    throw new Error('Настройте PostgreSQL, BETTER_AUTH_SECRET и APP_URL.');
  return betterAuth({
    appName: 'Trading Terminal',
    baseURL,
    secret,
    database: createPgPool(),
    emailAndPassword: {
      enabled: true,
      disableSignUp: !allowSetup,
      autoSignIn: false,
      minPasswordLength: 12,
    },
    trustedOrigins: [baseURL],
    session: { expiresIn: 60 * 60 * 24 * 14, updateAge: 60 * 60 * 24 },
    rateLimit: { enabled: true, storage: 'database', window: 60, max: 10 },
    advanced: { database: { generateId: 'uuid' } },
  });
}

export function getAuth() {
  auth ??= createAuth();
  return auth;
}
