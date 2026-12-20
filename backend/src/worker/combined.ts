import { ChildProcess, spawn } from 'child_process';
import fs from 'fs';
import path from 'path';

export const COMBINED_UNPRIVILEGED_UID = 1001;
export const COMBINED_UNPRIVILEGED_GID = 1001;

export interface CombinedChildSpec {
  name: 'backend' | 'worker';
  scriptPath: string;
  env: NodeJS.ProcessEnv;
}

export interface CombinedSpawnOptions {
  stdio: 'inherit';
  env: NodeJS.ProcessEnv;
  uid?: number;
  gid?: number;
}

export type CombinedSpawnFn = (
  command: string,
  args: string[],
  options: CombinedSpawnOptions,
) => ChildProcess;

export interface CombinedSupervisorOptions {
  backendScriptPath?: string;
  workerScriptPath?: string;
  storageDir?: string;
  shutdownTimeoutMs?: number;
  env?: NodeJS.ProcessEnv;
  getUid?: () => number;
  spawnImpl?: CombinedSpawnFn;
  logger?: (entry: Record<string, unknown>) => void;
  onExit?: (code: number) => void;
}

function chownTreeIfRootOwned(dirPath: string, uid: number, gid: number): void {
  const entries = fs.readdirSync(dirPath, { withFileTypes: true });
  for (const entry of entries) {
    const fullPath = path.join(dirPath, entry.name);
    const st = fs.lstatSync(fullPath);
    if (st.isSymbolicLink()) continue;
    if (st.uid === 0 || st.gid === 0) {
      fs.chownSync(fullPath, uid, gid);
    }
    if (entry.isDirectory()) {
      chownTreeIfRootOwned(fullPath, uid, gid);
    }
  }
}

export function resolveAndVerifyRenditionStorageDir(
  env: NodeJS.ProcessEnv = process.env,
  explicitDir?: string,
  isRoot = typeof process.getuid === 'function' && process.getuid() === 0,
): string {
  const configured = explicitDir?.trim() || env.MEDIA_RENDITION_STORAGE_DIR?.trim();
  if (env.NODE_ENV === 'production' && !configured) {
    throw new Error(
      'MEDIA_RENDITION_STORAGE_DIR is required in production; refusing ephemeral fallback.',
    );
  }
  const resolved = path.resolve(configured || '/data/renditions');
  fs.mkdirSync(resolved, { recursive: true });
  if (isRoot) {
    fs.chownSync(resolved, COMBINED_UNPRIVILEGED_UID, COMBINED_UNPRIVILEGED_GID);
    fs.chmodSync(resolved, 0o750);
    chownTreeIfRootOwned(resolved, COMBINED_UNPRIVILEGED_UID, COMBINED_UNPRIVILEGED_GID);
  } else {
    fs.accessSync(resolved, fs.constants.R_OK | fs.constants.W_OK);
  }
  return resolved;
}

export class CombinedSupervisor {
  private readonly backendScriptPath: string;
  private readonly workerScriptPath: string;
  private readonly shutdownTimeoutMs: number;
  private readonly env: NodeJS.ProcessEnv;
  private readonly getUid: () => number;
  private readonly spawnImpl: CombinedSpawnFn;
  private readonly logFn: (entry: Record<string, unknown>) => void;
  private readonly onExit: (code: number) => void;

  private readonly children = new Map<'backend' | 'worker', ChildProcess>();
  private readonly exited = new Set<'backend' | 'worker'>();
  private shuttingDown = false;
  private shutdownPromise: Promise<number> | null = null;
  private exitReported = false;

  constructor(options: CombinedSupervisorOptions = {}) {
    this.backendScriptPath =
      options.backendScriptPath ?? path.resolve(__dirname, '../index.js');
    this.workerScriptPath =
      options.workerScriptPath ?? path.resolve(__dirname, './index.js');
    this.env = options.env ?? process.env;
    this.getUid =
      options.getUid ??
      (() => (typeof process.getuid === 'function' ? process.getuid() : COMBINED_UNPRIVILEGED_UID));
    const rawTimeout = Number.parseInt(
      this.env.SHUTDOWN_TIMEOUT_MS || '10000',
      10,
    );
    this.shutdownTimeoutMs = Math.max(
      1000,
      options.shutdownTimeoutMs ?? (Number.isFinite(rawTimeout) ? rawTimeout + 2000 : 12000),
    );
    this.spawnImpl =
      options.spawnImpl ??
      ((cmd, args, opts) => spawn(cmd, args, opts));
    this.logFn =
      options.logger ??
      ((entry) => {
        console.log(JSON.stringify(entry));
      });
    this.onExit = options.onExit ?? ((code) => process.exit(code));
  }

  private log(
    level: 'info' | 'warn' | 'error',
    event: string,
    details: Record<string, unknown> = {},
  ): void {
    this.logFn({
      ts: new Date().toISOString(),
      level,
      component: 'combined-supervisor',
      event,
      ...details,
    });
  }

  public start(): void {
    const isRoot = this.getUid() === 0;
    const storageDir = resolveAndVerifyRenditionStorageDir(this.env, undefined, isRoot);
    const childEnvBase: NodeJS.ProcessEnv = isRoot
      ? {
          ...this.env,
          HOME: '/home/mediaworker',
          MEDIA_RENDITION_STORAGE_DIR: storageDir,
        }
      : {
          ...this.env,
          MEDIA_RENDITION_STORAGE_DIR: storageDir,
        };

    this.log('info', 'supervisor.starting', {
      storageDir,
      supervisorUid: this.getUid(),
      childUid: isRoot ? COMBINED_UNPRIVILEGED_UID : this.getUid(),
      childGid: isRoot ? COMBINED_UNPRIVILEGED_GID : undefined,
      backendPort: this.env.PORT || '8000',
      workerHealthHost: '127.0.0.1',
      workerHealthPort: this.env.MEDIA_WORKER_HEALTH_PORT || '8081',
    });

    const specs: CombinedChildSpec[] = [
      {
        name: 'backend',
        scriptPath: this.backendScriptPath,
        env: childEnvBase,
      },
      {
        name: 'worker',
        scriptPath: this.workerScriptPath,
        env: {
          ...childEnvBase,
          MEDIA_WORKER_HEALTH_HOST: '127.0.0.1',
          MEDIA_WORKER_HEALTH_PORT: this.env.MEDIA_WORKER_HEALTH_PORT || '8081',
        },
      },
    ];

    for (const spec of specs) {
      this.spawnChild(spec, isRoot);
    }
  }

  private spawnChild(spec: CombinedChildSpec, dropPrivileges: boolean): void {
    const spawnOpts: CombinedSpawnOptions = {
      stdio: 'inherit',
      env: spec.env,
    };
    if (dropPrivileges) {
      spawnOpts.uid = COMBINED_UNPRIVILEGED_UID;
      spawnOpts.gid = COMBINED_UNPRIVILEGED_GID;
    }
    const child = this.spawnImpl(process.execPath, [spec.scriptPath], spawnOpts);
    this.children.set(spec.name, child);
    this.log('info', 'supervisor.child_started', {
      child: spec.name,
      pid: child.pid ?? null,
    });

    child.once('error', (err) => {
      this.log('error', 'supervisor.child_spawn_error', {
        child: spec.name,
        error: String(err?.message ?? err),
      });
      if (!this.shuttingDown) {
        void this.handleUnexpectedExit(spec.name, 1, null);
      }
    });

    child.once('exit', (code, signal) => {
      this.exited.add(spec.name);
      if (this.shuttingDown) {
        return;
      }
      void this.handleUnexpectedExit(spec.name, code, signal);
    });
  }

  private async handleUnexpectedExit(
    childName: 'backend' | 'worker',
    code: number | null,
    signal: NodeJS.Signals | null,
  ): Promise<void> {
    this.log('error', 'supervisor.child_exited_unexpectedly', {
      child: childName,
      code,
      signal,
    });
    await this.shutdown(`CHILD_EXITED_${childName.toUpperCase()}`, code && code !== 0 ? code : 1);
  }

  public async shutdown(reason = 'SIGTERM', exitCode = 0): Promise<number> {
    if (this.shutdownPromise) {
      return this.shutdownPromise;
    }
    this.shuttingDown = true;
    const forwardSignal: NodeJS.Signals = reason === 'SIGINT' ? 'SIGINT' : 'SIGTERM';
    this.log('info', 'supervisor.shutting_down', { reason, forwardSignal });

    this.shutdownPromise = (async () => {
      for (const [name, child] of this.children.entries()) {
        if (!this.exited.has(name)) {
          try {
            child.kill(forwardSignal);
          } catch {
            // Child already exited
          }
        }
      }

      const waitAll = Promise.all(
        Array.from(this.children.entries()).map(([name, child]) => {
          if (this.exited.has(name)) return Promise.resolve();
          return new Promise<void>((resolve) => {
            child.once('exit', () => resolve());
          });
        }),
      );

      let timedOut = false;
      const timeoutPromise = new Promise<void>((resolve) => {
        const timer = setTimeout(() => {
          timedOut = true;
          resolve();
        }, this.shutdownTimeoutMs);
        timer.unref?.();
      });

      await Promise.race([waitAll, timeoutPromise]);

      if (timedOut) {
        this.log('warn', 'supervisor.shutdown_escalating_sigkill', {
          timeoutMs: this.shutdownTimeoutMs,
        });
        for (const [name, child] of this.children.entries()) {
          if (!this.exited.has(name)) {
            try {
              child.kill('SIGKILL');
            } catch {
              // Ignore
            }
          }
        }
      }

      const finalCode = timedOut && exitCode === 0 ? 1 : exitCode;
      if (!this.exitReported) {
        this.exitReported = true;
        this.log('info', 'supervisor.stopped', { exitCode: finalCode, timedOut });
        this.onExit(finalCode);
      }
      return finalCode;
    })();

    return this.shutdownPromise;
  }
}

if (require.main === module) {
  const supervisor = new CombinedSupervisor();
  process.once('SIGTERM', () => {
    void supervisor.shutdown('SIGTERM', 0);
  });
  process.once('SIGINT', () => {
    void supervisor.shutdown('SIGINT', 0);
  });
  try {
    supervisor.start();
  } catch (err: any) {
    console.error(
      JSON.stringify({
        ts: new Date().toISOString(),
        level: 'error',
        component: 'combined-supervisor',
        event: 'supervisor.fatal_startup_error',
        error: String(err?.message ?? err),
      }),
    );
    process.exit(1);
  }
}
