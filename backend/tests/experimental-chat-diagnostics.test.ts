import { afterEach, describe, expect, it, vi } from "vitest";

const config = vi.hoisted(() => ({ NODE_ENV: "test", EXPERIMENTAL_CHAT_DIAGNOSTICS: false }));
vi.mock("../src/config/env.js", () => ({ env: config }));

afterEach(() => {
  vi.useRealTimers();
  vi.restoreAllMocks();
  vi.resetModules();
});

describe("experimental chat diagnostics", () => {
  it("is quiet by default", async () => {
    vi.useFakeTimers();
    const report = vi.spyOn(console, "info").mockImplementation(() => {});
    const { countChatEvent } = await import("../src/modules/experimental-chat/diagnostics.js");
    countChatEvent("rateLimited");
    vi.advanceTimersByTime(60_000);
    expect(report).not.toHaveBeenCalled();
  });

  it("reports only fixed-size timings, counters and gauges", async () => {
    config.EXPERIMENTAL_CHAT_DIAGNOSTICS = true;
    vi.useFakeTimers({ toFake: ["performance", "setTimeout", "clearTimeout"] });
    const report = vi.spyOn(console, "info").mockImplementation(() => {});
    try {
      const { adjustChatGauge, countChatEvent, timeChatOperation } = await import("../src/modules/experimental-chat/diagnostics.js");
      adjustChatGauge("connections", 1);
      adjustChatGauge("subscriptions", 1);
      await timeChatOperation("save", async () => { vi.advanceTimersByTime(10); });
      await timeChatOperation("save", async () => { vi.advanceTimersByTime(20); });
      countChatEvent("transactionRetry");
      vi.advanceTimersByTime(59_970);
      expect(report).toHaveBeenCalledExactlyOnceWith("Experimental chat diagnostics", {
        intervalMs: 60_000, durations: { save: { samples: 2, totalMs: 30, maxMs: 20 } },
        counters: { transactionRetry: 1 }, connections: 1, subscriptions: 1
      });
      adjustChatGauge("connections", -1);
      adjustChatGauge("subscriptions", -1);
      vi.advanceTimersByTime(60_000);
      expect(report).toHaveBeenLastCalledWith("Experimental chat diagnostics", {
        intervalMs: 60_000, durations: {}, counters: {}, connections: 0, subscriptions: 0
      });
      expect(vi.getTimerCount()).toBe(0);
    } finally {
      config.EXPERIMENTAL_CHAT_DIAGNOSTICS = false;
    }
  });
});
