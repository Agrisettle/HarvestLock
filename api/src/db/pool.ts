import { Pool } from "pg";

const connectionString = process.env.DATABASE_URL;
if (!connectionString) {
  throw new Error("DATABASE_URL is not set — copy .env.example to .env and fill it in");
}

// One pool for the process. Fastify's lifecycle (start/stop) owns closing
// it — see src/server.ts's onClose hook, not this module.
export const pool = new Pool({ connectionString });

/**
 * Work that must finish before the pool drains. A long-lived checked-out
 * client (the SSE LISTEN connection in src/events/store.ts, #541) would
 * otherwise make pool.end() wait forever, so its owner registers a
 * release here and every shutdown path — server onClose, workers,
 * scripts and tests that end the pool directly — gets it for free.
 */
const beforeEndHooks: Array<() => Promise<void>> = [];

export function onBeforePoolEnd(hook: () => Promise<void>): void {
  beforeEndHooks.push(hook);
}

const endPool = pool.end.bind(pool);
pool.end = (async () => {
  for (const hook of beforeEndHooks) {
    await hook().catch(() => undefined);
  }
  return endPool();
}) as typeof pool.end;
