import { EventEmitter } from 'events';
import fs from 'fs';
import os from 'os';
import path from 'path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { LocalVolumeRenditionStorage } from '../src/modules/media/rendition.storage';
import {
  CombinedSupervisor,
  resolveAndVerifyRenditionStorageDir,
} from '../src/worker/combined';

function createFakeChild(pid: number) {
  const proc = new EventEmitter() as any;
  proc.pid = pid;
  proc.kill = vi.fn().mockImplementation((sig: string) => {
    if (sig === 'SIGTERM' || sig === 'SIGINT' || sig === 'SIGKILL') {
      setImmediate(() => proc.emit('exit', 0, sig));
    }
    return true;
  });
  return proc;
}

describe('Phase 2 — Combined Railway Supervisor & Persistent Storage Enforcement', () => {
  const tempDirs: string[] = [];

  afterEach(() => {
    while (tempDirs.length > 0) {
      fs.rmSync(tempDirs.pop()!, { recursive: true, force: true });
    }
  });

  it('refuses ephemeral temp fallback in production when MEDIA_RENDITION_STORAGE_DIR is unset', () => {
    const origNodeEnv = process.env.NODE_ENV;
    const origDir = process.env.MEDIA_RENDITION_STORAGE_DIR;
    try {
      process.env.NODE_ENV = 'production';
      delete process.env.MEDIA_RENDITION_STORAGE_DIR;
      expect(() => new LocalVolumeRenditionStorage()).toThrow(/MEDIA_RENDITION_STORAGE_DIR is required/);
      expect(() => resolveAndVerifyRenditionStorageDir({ NODE_ENV: 'production' })).toThrow(
        /MEDIA_RENDITION_STORAGE_DIR is required/,
      );
    } finally {
      process.env.NODE_ENV = origNodeEnv;
      if (origDir !== undefined) process.env.MEDIA_RENDITION_STORAGE_DIR = origDir;
      else delete process.env.MEDIA_RENDITION_STORAGE_DIR;
    }
  });

  it('starts backend and worker with internal-only 127.0.0.1:8081 worker health binding and shared storage', async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'synctheater-combined-'));
    tempDirs.push(dir);

    const spawned: Array<{ args: string[]; env: NodeJS.ProcessEnv }> = [];
    const backendProc = createFakeChild(101);
    const workerProc = createFakeChild(102);
    const exitSpy = vi.fn();

    const supervisor = new CombinedSupervisor({
      env: { NODE_ENV: 'production', PORT: '9000', MEDIA_RENDITION_STORAGE_DIR: dir },
      spawnImpl: (_cmd, args, opts) => {
        spawned.push({ args, env: opts.env });
        return spawned.length === 1 ? backendProc : workerProc;
      },
      onExit: exitSpy,
      logger: () => {},
    });

    supervisor.start();
    expect(spawned).toHaveLength(2);
    expect(spawned[0].env.MEDIA_RENDITION_STORAGE_DIR).toBe(path.resolve(dir));
    expect(spawned[1].env.MEDIA_RENDITION_STORAGE_DIR).toBe(path.resolve(dir));
    expect(spawned[1].env.MEDIA_WORKER_HEALTH_HOST).toBe('127.0.0.1');
    expect(spawned[1].env.MEDIA_WORKER_HEALTH_PORT).toBe('8081');

    const code = await supervisor.shutdown('SIGTERM', 0);
    expect(code).toBe(0);
    expect(backendProc.kill).toHaveBeenCalledWith('SIGTERM');
    expect(workerProc.kill).toHaveBeenCalledWith('SIGTERM');
    expect(exitSpy).toHaveBeenCalledWith(0);
  });

  it('detects unexpected worker termination, stops backend cleanly, and exits non-zero', async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'synctheater-combined-crash-'));
    tempDirs.push(dir);

    const backendProc = createFakeChild(201);
    const workerProc = createFakeChild(202);
    let count = 0;
    const exitSpy = vi.fn();

    const supervisor = new CombinedSupervisor({
      env: { NODE_ENV: 'production', MEDIA_RENDITION_STORAGE_DIR: dir },
      spawnImpl: () => {
        count += 1;
        return count === 1 ? backendProc : workerProc;
      },
      onExit: exitSpy,
      logger: () => {},
    });

    supervisor.start();
    workerProc.emit('exit', 1, null);

    await vi.waitFor(() => {
      expect(exitSpy).toHaveBeenCalledWith(1);
    });
    expect(backendProc.kill).toHaveBeenCalledWith('SIGTERM');
  });

  it('drops child privileges to uid 1001 / gid 1001 when supervisor starts as root (uid 0)', async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'synctheater-combined-root-'));
    tempDirs.push(dir);

    const spawnCalls: Array<{ uid?: number; gid?: number; home?: string }> = [];
    const backendProc = createFakeChild(301);
    const workerProc = createFakeChild(302);
    let count = 0;

    const supervisor = new CombinedSupervisor({
      env: { NODE_ENV: 'production', MEDIA_RENDITION_STORAGE_DIR: dir },
      getUid: () => 0,
      spawnImpl: (_cmd, _args, opts) => {
        spawnCalls.push({ uid: opts.uid, gid: opts.gid, home: opts.env.HOME });
        count += 1;
        return count === 1 ? backendProc : workerProc;
      },
      onExit: vi.fn(),
      logger: () => {},
    });

    supervisor.start();
    expect(spawnCalls).toHaveLength(2);
    expect(spawnCalls[0]).toEqual({ uid: 1001, gid: 1001, home: '/home/mediaworker' });
    expect(spawnCalls[1]).toEqual({ uid: 1001, gid: 1001, home: '/home/mediaworker' });

    await supervisor.shutdown('SIGTERM', 0);
  });
});
