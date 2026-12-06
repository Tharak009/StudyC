import { StreamChat } from "stream-chat";
import { vi } from "vitest";
import { env } from "../../src/config/env.js";
import { streamService } from "../../src/services/stream.service.js";

export const fixtureStreamKey = "studyconnect-offline-test";

export function installOfflineStream() {
  const previous = env.STREAM_API_KEY;
  env.STREAM_API_KEY = fixtureStreamKey;
  const transport = vi.fn(async (config: Parameters<NonNullable<import("axios").AxiosAdapter>>[0]) => {
    const path = new URL(config.url!, "http://127.0.0.1:1").pathname;
    const match = /^\/channels\/(messaging)\/([^/]+)(?:\/query)?$/.exec(path);
    if (!["/users", "/app"].includes(path) && !match) throw new Error("Unexpected offline Stream operation");
    const channel = match && { type: match[1], id: match[2], cid: `${match[1]}:${match[2]}`, config: {} };
    return { config, data: { channel, messages: [], members: [], watchers: [], read: [], users: {} }, status: 200, statusText: "OK", headers: {} };
  });
  const client = new StreamChat(fixtureStreamKey, "offline-fixture-secret-for-signing-only", {
    baseURL: "http://127.0.0.1:1", adapter: transport
  });
  const getClient = vi.spyOn(streamService, "getClient").mockReturnValue(client);
  const isConfigured = vi.spyOn(streamService, "isConfigured").mockReturnValue(true);
  return { transport, restore() {
    getClient.mockRestore();
    isConfigured.mockRestore();
    env.STREAM_API_KEY = previous;
  } };
}
