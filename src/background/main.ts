/**
 * Solveran Cookie Manager — Manifest V3 service worker.
 *
 * The popup drives every cookie operation directly through chrome.cookies,
 * so this worker only seeds default preferences on install/update.
 * Everything runs 100% locally: no network requests, no telemetry.
 */

const DEFAULT_PREFERENCES: Readonly<Record<string, unknown>> = {
  'scm.theme': 'system',
  'scm.domainLock': { enabled: false, domains: [] as string[] },
};

chrome.runtime.onInstalled.addListener(() => {
  void seedDefaults();
});

async function seedDefaults(): Promise<void> {
  try {
    const keys = Object.keys(DEFAULT_PREFERENCES);
    const existing = await chrome.storage.local.get(keys);
    const missing: Record<string, unknown> = {};
    for (const key of keys) {
      if (!(key in existing)) {
        missing[key] = DEFAULT_PREFERENCES[key];
      }
    }
    if (Object.keys(missing).length > 0) {
      await chrome.storage.local.set(missing);
    }
  } catch {
    // Storage may be unavailable in restricted contexts; never crash the worker.
  }
}

export {};
