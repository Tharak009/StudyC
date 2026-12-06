import { env } from "../../config/env.js";

const enabled = env.EXPERIMENTAL_CHAT_DIAGNOSTICS && env.NODE_ENV !== "production";
type Duration = "save" | "history" | "recovery" | "upload" | "download" | "cleanup";
type Counter = "transactionRetry" | "storageError" | "rateLimited" | "cleanupRetry";
type Gauge = "connections" | "subscriptions";
const durations = new Map<Duration, { samples: number; totalMs: number; maxMs: number }>();
const counters = new Map<Counter, number>();
const gauges = { connections: 0, subscriptions: 0 };
let timer: ReturnType<typeof setTimeout> | undefined;

function scheduleReport() {
  timer ??= setTimeout(() => {
    timer = undefined;
    console.info("Experimental chat diagnostics", {
      intervalMs: 60_000, durations: Object.fromEntries(durations), counters: Object.fromEntries(counters), ...gauges
    });
    durations.clear();
    counters.clear();
    if (gauges.connections) scheduleReport();
  }, 60_000).unref();
}

export function countChatEvent(name: Counter) {
  if (!enabled) return;
  counters.set(name, (counters.get(name) ?? 0) + 1);
  scheduleReport();
}

export function adjustChatGauge(name: Gauge, delta: 1 | -1) {
  if (!enabled) return;
  gauges[name] += delta;
  scheduleReport();
}

export function startChatTimer(name: Duration) {
  if (!enabled) return () => {};
  const start = performance.now();
  return () => {
    const elapsed = performance.now() - start;
    const stats = durations.get(name) ?? { samples: 0, totalMs: 0, maxMs: 0 };
    stats.samples++;
    stats.totalMs += elapsed;
    stats.maxMs = Math.max(stats.maxMs, elapsed);
    durations.set(name, stats);
    scheduleReport();
  };
}

export async function timeChatOperation<T>(name: Duration, work: () => Promise<T>) {
  const stop = startChatTimer(name);
  try { return await work(); }
  finally { stop(); }
}
