import { beforeAll, describe, expect, test } from 'bun:test';
import { cloudFetch } from '../server/cloud/application';
import { migrateDatabase } from '../server/cloud/migrate';

const localDatabase = process.env.DATABASE_URL?.includes('@127.0.0.1:54329/');
const origin = 'http://127.0.0.1:4001';

describe.skipIf(!localDatabase)(
  'personal cloud application with real PostgreSQL',
  () => {
    let cookie = '';
    beforeAll(async () => {
      await migrateDatabase();
      const response = await cloudFetch(
        new Request(`${origin}/api/auth/sign-in/email`, {
          method: 'POST',
          headers: { Origin: origin, 'Content-Type': 'application/json' },
          body: JSON.stringify({
            email: 'owner@terminal.local',
            password: process.env.INITIAL_OWNER_PASSWORD,
          }),
        }),
      );
      expect(response.status).toBe(200);
      cookie = response.headers
        .getSetCookie()
        .map((value) => value.split(';')[0])
        .join('; ');
      expect(cookie.length).toBeGreaterThan(0);
    });

    test('keeps data private and reports the authenticated owner', async () => {
      expect(
        (await cloudFetch(new Request(`${origin}/api/history`))).status,
      ).toBe(401);
      const publicConfig = await cloudFetch(
        new Request(`${origin}/api/config`),
      );
      expect(await publicConfig.json()).toEqual({
        mode: 'cloud',
        appOrigin: origin,
        authenticated: false,
      });
      const privateConfig = await cloudFetch(
        new Request(`${origin}/api/config`, { headers: { Cookie: cookie } }),
      );
      expect(await privateConfig.json()).toMatchObject({
        mode: 'cloud',
        authenticated: true,
      });
    });

    test('rejects external origins and mutations without the application header', async () => {
      const response = await cloudFetch(
        new Request(`${origin}/api/preferences`, {
          method: 'PUT',
          headers: {
            Cookie: cookie,
            Origin: 'https://attacker.example',
            'Content-Type': 'application/json',
          },
          body: '{}',
        }),
      );
      expect(response.status).toBe(403);
      const noHeader = await cloudFetch(
        new Request(`${origin}/api/preferences`, {
          method: 'PUT',
          headers: {
            Cookie: cookie,
            Origin: origin,
            'Content-Type': 'application/json',
          },
          body: '{}',
        }),
      );
      expect(noHeader.status).toBe(403);
    });

    test('provides the configured login origin on an alternate deployment address', async () => {
      const alternateOrigin = 'https://project-u608p.vercel.app';
      const response = await cloudFetch(
        new Request(`${alternateOrigin}/api/config`),
      );
      expect(response.status).toBe(200);
      expect(await response.json()).toMatchObject({
        mode: 'cloud',
        appOrigin: origin,
      });
    });

    test('merges preference updates as native JSON objects and preserves individual instruments', async () => {
      const initial = await (
        await cloudFetch(
          new Request(`${origin}/api/preferences`, {
            headers: { Cookie: cookie },
          }),
        )
      ).json();
      for (const change of [
        { pointValues: { gold: '2.75' } },
        { timeZone: 'UTC', pointValues: { eur: '0.1' } },
      ]) {
        const response = await cloudFetch(
          new Request(`${origin}/api/preferences`, {
            method: 'PUT',
            headers: {
              Cookie: cookie,
              Origin: origin,
              'Content-Type': 'application/json',
              'X-Terminal-Client': 'web',
            },
            body: JSON.stringify(change),
          }),
        );
        expect(response.status).toBe(200);
      }
      const response = await cloudFetch(
        new Request(`${origin}/api/preferences`, {
          headers: { Cookie: cookie },
        }),
      );
      expect(await response.json()).toEqual({
        ...initial,
        timeZone: 'UTC',
        pointValues: { ...initial.pointValues, gold: '2.75', eur: '0.1' },
      });
    });

    test('does not allow public registration', async () => {
      const response = await cloudFetch(
        new Request(`${origin}/api/auth/sign-up/email`, {
          method: 'POST',
          headers: { Origin: origin, 'Content-Type': 'application/json' },
          body: JSON.stringify({
            name: 'Visitor',
            email: 'visitor@example.com',
            password: 'unusable-example-password',
          }),
        }),
      );
      expect(response.ok).toBe(false);
    });

    test('reports invalid uploads instead of publishing an unusable dataset', async () => {
      const response = await cloudFetch(
        new Request(`${origin}/api/imports`, {
          method: 'POST',
          headers: {
            Cookie: cookie,
            Origin: origin,
            'Content-Type': 'application/json',
            'X-Terminal-Client': 'web',
          },
          body: '{}',
        }),
      );
      expect(response.status).toBe(400);
    });
  },
);
