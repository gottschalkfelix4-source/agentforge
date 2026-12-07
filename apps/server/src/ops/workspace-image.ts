import type { Db } from '../db/index.js';

/**
 * The workspace image reference. The environment (`WORKSPACE_IMAGE`) provides the default; a value
 * stored in the settings table (settable in Einstellungen → System) overrides it, so the image can
 * be switched — and then pulled — without touching the compose stack.
 */

export const WORKSPACE_IMAGE_SETTING_KEY = 'workspaceImage';

export const DEFAULT_WORKSPACE_IMAGE = 'agentforge-workspace:dev';

export function envWorkspaceImage(): string {
  return process.env.WORKSPACE_IMAGE ?? DEFAULT_WORKSPACE_IMAGE;
}

/** Stored setting (null = not set, fall back to the environment). */
export function storedWorkspaceImage(db: Db): string | null {
  const row = db.get<{ value_json: string }>('SELECT value_json FROM settings WHERE key = ?', WORKSPACE_IMAGE_SETTING_KEY);
  if (!row) return null;
  try {
    const v = JSON.parse(row.value_json) as unknown;
    return typeof v === 'string' && v.trim() ? v.trim() : null;
  } catch {
    return null;
  }
}

export function setStoredWorkspaceImage(db: Db, ref: string | null) {
  if (ref === null) db.run('DELETE FROM settings WHERE key = ?', WORKSPACE_IMAGE_SETTING_KEY);
  else {
    db.run(
      'INSERT INTO settings (key, value_json) VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET value_json = excluded.value_json',
      WORKSPACE_IMAGE_SETTING_KEY,
      JSON.stringify(ref),
    );
  }
}

export function effectiveWorkspaceImage(db: Db): string {
  return storedWorkspaceImage(db) ?? envWorkspaceImage();
}