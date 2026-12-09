type Log = { info: (msg: string) => void };

export type Worker = { stop: () => Promise<void> };

/**
 * Phase 0 stub. The real worker (claim loop, leases, idle mode, startup sweep) arrives in phase 5
 * (SPEC §10.5, §10.11). It deliberately does nothing periodic: an idle worker must not touch the
 * database, so Neon can suspend.
 */
export function startWorker(log: Log): Worker {
  log.info('worker started (stub: no jobs until phase 5)');
  return {
    stop: async () => {
      log.info('worker stopped');
    },
  };
}
