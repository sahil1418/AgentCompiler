import { randomBytes } from 'node:crypto';
import { hostname } from 'node:os';
import { advance, type RuntimeDeps } from '../core/runtime/advance.js';
import { claimNext, expireLease, heartbeat, HEARTBEAT_MS, type Lease } from '../core/runtime/lease.js';
import { cleanupExpiredWorkspaces, expireOverdueApprovals, msUntilNextEvent } from '../core/runtime/sweep.js';

type Log = {
  info: (obj: object | string, msg?: string) => void;
  error: (obj: object | string, msg?: string) => void;
  warn: (obj: object, msg: string) => void;
};

export type WorkerOptions = RuntimeDeps & {
  log: Log;
  /** Active mode polls this often (SPEC §10.11: 1 s). */
  pollMs?: number;
  /** With nothing claimable for this long, go idle: no polling at all (SPEC §10.11: 2 min). */
  idleAfterMs?: number;
};

export type Worker = {
  /** Wake triggers: a run queued, an approval decided, a message arrived. Cheap; safe to call often. */
  wake: () => void;
  stop: () => Promise<void>;
  /** For tests and health views: 'active' polls, 'idle' waits for a wake or its one timer. */
  mode: () => 'active' | 'idle' | 'stopped';
  /** Resolves when the current activation has gone idle (tests). */
  whenIdle: () => Promise<void>;
};

/**
 * The background worker (SPEC §10.5, §10.11). Runs in the API process. Active: claims runs every
 * pollMs and heartbeats the one it holds. Idle: issues no queries until woken or until its single timer
 * (the soonest due event) fires, so Neon can suspend. Startup runs one recovery sweep before anything else.
 */
export function startWorker(opts: WorkerOptions): Worker {
  const { db, log } = opts;
  const pollMs = opts.pollMs ?? 1_000;
  const idleAfterMs = opts.idleAfterMs ?? 120_000;
  const workerId = `${hostname()}:${process.pid}:${randomBytes(3).toString('hex')}`;

  let state: 'active' | 'idle' | 'stopped' = 'active';
  let idleTimer: NodeJS.Timeout | null = null;
  let interruptSleep: (() => void) | null = null;
  let current: { lease: Lease; done: Promise<void> } | null = null;
  let loopDone: Promise<void> = Promise.resolve();
  let idleWaiters: (() => void)[] = [];

  const sleep = (ms: number) =>
    new Promise<void>((resolve) => {
      const t = setTimeout(done, ms);
      function done() {
        clearTimeout(t);
        interruptSleep = null;
        resolve();
      }
      interruptSleep = done;
    });

  async function runClaimed(lease: Lease): Promise<void> {
    const beat = setInterval(() => {
      heartbeat(db, lease).catch((err: unknown) =>
        log.error({ err, runId: lease.runId }, 'heartbeat failed'),
      );
    }, HEARTBEAT_MS);
    try {
      await advance(opts, lease);
    } catch (err) {
      // The run stays leased; when the lease expires it is reclaimed (and counted toward CRASH_LOOP).
      log.error({ err, runId: lease.runId }, 'run step failed');
    } finally {
      clearInterval(beat);
    }
  }

  async function loop(): Promise<void> {
    let lastWork = Date.now();
    try {
      await expireOverdueApprovals(db);
    } catch (err) {
      log.error({ err }, 'approval expiry failed');
    }
    while (state === 'active') {
      let lease: Lease | null = null;
      try {
        lease = await claimNext(db, workerId);
      } catch (err) {
        log.error({ err }, 'claim failed');
      }
      if (lease) {
        const done = runClaimed(lease);
        current = { lease, done };
        await done;
        current = null;
        lastWork = Date.now();
        continue;
      }
      if (Date.now() - lastWork >= idleAfterMs) {
        await goIdle();
        return;
      }
      await sleep(pollMs);
    }
  }

  async function goIdle(): Promise<void> {
    if (state !== 'active') return;
    state = 'idle';
    try {
      const ms = await msUntilNextEvent(db);
      // setTimeout caps at about 24.8 days; a later event just re-arms on the next idle.
      if (ms !== null && state === 'idle') idleTimer = setTimeout(wake, Math.min(ms + 50, 2_147_000_000));
    } catch (err) {
      log.error({ err }, 'idle scheduling failed');
      idleTimer = setTimeout(wake, 60_000);
    }
    log.info('worker idle');
    const waiters = idleWaiters;
    idleWaiters = [];
    for (const w of waiters) w();
  }

  function wake(): void {
    if (state === 'stopped') return;
    if (state === 'active') {
      interruptSleep?.();
      return;
    }
    if (idleTimer) clearTimeout(idleTimer);
    idleTimer = null;
    state = 'active';
    loopDone = loop();
  }

  async function startup(): Promise<void> {
    try {
      const expired = await expireOverdueApprovals(db);
      const removed = await cleanupExpiredWorkspaces(db);
      log.info(
        { expiredApprovals: expired, removedWorkspaces: removed, workerId },
        'worker startup sweep done',
      );
    } catch (err) {
      log.error({ err }, 'startup sweep failed');
    }
    await loop();
  }

  loopDone = startup();

  return {
    wake,
    mode: () => state,
    whenIdle: () => (state === 'idle' ? Promise.resolve() : new Promise((r) => idleWaiters.push(r))),
    stop: async () => {
      if (state === 'stopped') return;
      state = 'stopped';
      if (idleTimer) clearTimeout(idleTimer);
      interruptSleep?.();
      const held = current;
      if (held) {
        // Let the current step finish briefly; otherwise give the lease up so any worker can reclaim it.
        const finished = await Promise.race([
          held.done.then(() => true),
          new Promise<boolean>((r) => setTimeout(() => r(false), 5_000)),
        ]);
        if (!finished) await expireLease(db, held.lease).catch(() => undefined);
      }
      await Promise.race([loopDone, new Promise((r) => setTimeout(r, 6_000))]);
      log.info('worker stopped');
    },
  };
}
