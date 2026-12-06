import { availableParallelism } from "node:os";
import { expect } from "vitest";

export const benchmarkEnabled = process.env.EXPERIMENTAL_CHAT_BENCHMARK === "true";

export async function measureChat(label: string, users: number, operations: number, run: (index: number) => Promise<unknown>, concurrency = 1) {
  const before = process.memoryUsage();
  const cpu = process.cpuUsage();
  const start = performance.now();
  const latencies: number[] = [];
  const errors: unknown[] = [];
  let next = 0;
  await Promise.all(Array.from({ length: concurrency }, async () => {
    while (next < operations) {
      const index = next++;
      const sent = performance.now();
      try {
        await run(index);
        latencies.push(performance.now() - sent);
      } catch (error) {
        errors.push(error);
      }
    }
  }));
  latencies.sort((a, b) => a - b);
  const round = (value: number) => Number(value.toFixed(2));
  const duration = performance.now() - start;
  const usage = process.cpuUsage(cpu);
  const after = process.memoryUsage();
  const percentile = (percent: number) => round(latencies[Math.ceil(latencies.length * percent) - 1] ?? 0);
  console.info("CHAT_BENCHMARK", JSON.stringify({ label, users, concurrency, operations, durationMs: round(duration),
    succeeded: latencies.length, failed: errors.length, opsPerSecond: round(operations * 1000 / duration),
    avgMs: round(latencies.reduce((a, b) => a + b, 0) / Math.max(1, latencies.length)),
    p50Ms: percentile(0.5), p95Ms: latencies.length >= 20 ? percentile(0.95) : undefined,
    p99Ms: latencies.length >= 100 ? percentile(0.99) : undefined,
    nodeCpuMs: round((usage.user + usage.system) / 1000), rssMiB: round(after.rss / 2 ** 20),
    rssDeltaMiB: round((after.rss - before.rss) / 2 ** 20), node: process.version, platform: process.platform, cpus: availableParallelism() }));
  expect(errors, `${label} failed operations`).toEqual([]);
}

interface ChatPlan {
  executionStats: { nReturned: number; totalDocsExamined: number; totalKeysExamined: number; executionTimeMillis: number };
  queryPlanner: { winningPlan: Record<string, unknown> };
}

export function reportPlan(label: string, result: unknown) {
  const { executionStats, queryPlanner } = result as ChatPlan;
  const stages = new Set<string>();
  const indexes = new Set<string>();
  function visit(value: unknown) {
    if (!value || typeof value !== "object") return;
    if ("stage" in value && typeof value.stage === "string") stages.add(value.stage);
    if ("indexName" in value && typeof value.indexName === "string") indexes.add(value.indexName);
    for (const child of Object.values(value)) visit(child);
  }
  visit(queryPlanner.winningPlan);
  const { nReturned, totalDocsExamined, totalKeysExamined, executionTimeMillis } = executionStats;
  console.info("CHAT_QUERY_PLAN", JSON.stringify({ label, nReturned, totalDocsExamined, totalKeysExamined, executionTimeMillis,
    stages: [...stages], indexes: [...indexes] }));
}
