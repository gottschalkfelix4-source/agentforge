import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { afterAll, describe, expect, it } from 'vitest';
import { Db } from '../db/index.js';
import { DEFAULT_WORKSPACE_IMAGE, effectiveWorkspaceImage, envWorkspaceImage, setStoredWorkspaceImage, storedWorkspaceImage, WORKSPACE_IMAGE_SETTING_KEY } from './workspace-image.js';

const dir = mkdtempSync(path.join(tmpdir(), 'vibe-wsimg-test-'));
const db = new Db(path.join(dir, 'db', 'vibe.sqlite'));
const envBackup = process.env.WORKSPACE_IMAGE;

afterAll(() => {
  db.close();
  rmSync(dir, { recursive: true, force: true });
  if (envBackup === undefined) delete process.env.WORKSPACE_IMAGE;
  else process.env.WORKSPACE_IMAGE = envBackup;
});

const putRaw = (value: string) =>
  db.run(
    'INSERT INTO settings (key, value_json) VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET value_json = excluded.value_json',
    WORKSPACE_IMAGE_SETTING_KEY,
    value,
  );

describe('workspace image setting', () => {
  it('falls back to the environment when nothing is stored', () => {
    process.env.WORKSPACE_IMAGE = 'registry.example/img:1';
    expect(envWorkspaceImage()).toBe('registry.example/img:1');
    expect(storedWorkspaceImage(db)).toBeNull();
    expect(effectiveWorkspaceImage(db)).toBe('registry.example/img:1');
  });

  it('uses the built-in default when neither env nor setting is set', () => {
    delete process.env.WORKSPACE_IMAGE;
    expect(envWorkspaceImage()).toBe(DEFAULT_WORKSPACE_IMAGE);
    expect(effectiveWorkspaceImage(db)).toBe(DEFAULT_WORKSPACE_IMAGE);
  });

  it('stores, overrides and resets to the env default', () => {
    process.env.WORKSPACE_IMAGE = 'registry.example/img:1';
    setStoredWorkspaceImage(db, 'ghcr.io/o/agentforge-workspace:latest');
    expect(storedWorkspaceImage(db)).toBe('ghcr.io/o/agentforge-workspace:latest');
    expect(effectiveWorkspaceImage(db)).toBe('ghcr.io/o/agentforge-workspace:latest');
    setStoredWorkspaceImage(db, '  spaced:tag  ');
    expect(storedWorkspaceImage(db)).toBe('spaced:tag');
    setStoredWorkspaceImage(db, null);
    expect(storedWorkspaceImage(db)).toBeNull();
    expect(effectiveWorkspaceImage(db)).toBe('registry.example/img:1');
  });

  it('ignores corrupt, non-string and empty stored values', () => {
    putRaw('42');
    expect(storedWorkspaceImage(db)).toBeNull();
    putRaw('{"a":1}');
    expect(storedWorkspaceImage(db)).toBeNull();
    putRaw('{broken');
    expect(storedWorkspaceImage(db)).toBeNull();
    putRaw('"   "');
    expect(storedWorkspaceImage(db)).toBeNull();
    expect(effectiveWorkspaceImage(db)).toBe('registry.example/img:1');
  });
});