import { apiRequest, getJson } from './cloud-api';

export interface CloudPreferences {
  timeZone?: string;
  pointValues?: Record<string, string>;
}

let preferences: CloudPreferences = {};
let pendingWrite = Promise.resolve();

/** Called before rendering App so synchronous controls start from server values. */
export async function initializeCloudPreferences(): Promise<void> {
  preferences = await getJson<CloudPreferences>('/api/preferences');
}

export function getCloudPreferences(): Readonly<CloudPreferences> {
  return preferences;
}

export function saveCloudPreferences(change: CloudPreferences): Promise<void> {
  // Preserve typing order when several changes are saved before the first returns.
  const write = pendingWrite
    .catch(() => undefined)
    .then(async () => {
      await apiRequest('/api/preferences', {
        method: 'PUT',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(change),
      });
      preferences = {
        ...preferences,
        ...change,
        pointValues: { ...preferences.pointValues, ...change.pointValues },
      };
    });
  pendingWrite = write;
  return write;
}
