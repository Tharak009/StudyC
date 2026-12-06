import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import express from "express";
import jwt from "jsonwebtoken";
import { Server } from "socket.io";
import { io as connectSocket, type Socket } from "socket.io-client";
import request from "supertest";
import { afterEach, describe, expect, it, vi } from "vitest";
import { env } from "../src/config/env.js";
import { errorMiddleware } from "../src/middlewares/error.middleware.js";
import { createExperimentalAccess } from "../src/modules/experimental-chat/access.js";
import { createExperimentalChatGate } from "../src/modules/experimental-chat/gate.js";
import { createExperimentalChatRouter } from "../src/modules/experimental-chat/routes.js";
import { registerExperimentalChatNamespace } from "../src/modules/experimental-chat/socket.js";
import { userRepository } from "../src/repositories/user.repository.js";

const userId = "aaaaaaaaaaaaaaaaaaaaaaaa";
const otherId = "bbbbbbbbbbbbbbbbbbbbbbbb";
const communityId = "cccccccccccccccccccccccc";
const groupId = "dddddddddddddddddddddddd";
const user = { id: userId, role: "STUDENT", status: "ACTIVE" };
const options = { environment: "test", enabled: "true", accountIds: userId, hasCustomAccessTokenSecret: true };

function token(expiresIn = 60) {
  return jwt.sign({ sub: userId, type: "access" }, env.JWT_ACCESS_SECRET, { expiresIn });
}

afterEach(() => vi.restoreAllMocks());

describe("experimental chat capability API", () => {
  const path = "/api/experimental-chat/v1/capabilities";
  function app(config = options, account: Record<string, unknown> | null = user) {
    vi.spyOn(userRepository, "findById").mockResolvedValue(account as Awaited<ReturnType<typeof userRepository.findById>>);
    const api = express();
    api.use("/api/experimental-chat/v1", createExperimentalChatRouter(createExperimentalChatGate(config)));
    api.use(errorMiddleware);
    return api;
  }

  it.each([
    ["enabled", {}, true],
    ["disabled", { enabled: "false" }, false],
    ["production", { environment: "production" }, false],
    ["outside allowlist", { accountIds: otherId }, false],
    ["malformed allowlist", { accountIds: userId + ",invalid" }, false],
    ["default signing secret", { hasCustomAccessTokenSecret: false }, false]
  ] as const)("%s returns only the capability", async (_name, overrides, enabled) => {
    const result = await request(app({ ...options, ...overrides })).get(path)
      .set("Authorization", "Bearer " + token()).expect(200);
    expect(result.body.data).toEqual({ enabled });
    expect(result.headers["cache-control"]).toBe("no-store");
  });

  it("rejects missing, expired and invalid access tokens", async () => {
    const api = app();
    await request(api).get(path).expect(401);
    await request(api).get(path).set("Authorization", "Bearer " + token(-5)).expect(401);
    await request(api).get(path).set("Authorization", "Bearer invalid").expect(401);
  });

  it("rejects suspended, missing and password-revoked accounts", async () => {
    const header = "Bearer " + token();
    await request(app(options, { ...user, status: "SUSPENDED" })).get(path).set("Authorization", header).expect(403);
    await request(app(options, null)).get(path).set("Authorization", header).expect(401);
    await request(app(options, { ...user, passwordChangedAt: new Date(Date.now() + 1000) }))
      .get(path).set("Authorization", header).expect(401);
  });
});

describe("experimental chat namespace", () => {
  let server: Server | undefined;
  const clients: Socket[] = [];
  let url: string;
  let eligible: boolean;
  let account: { status: string; passwordChangedAt?: Date } | null;
  let findUser: ReturnType<typeof vi.fn<(id: string) => Promise<typeof account>>>;

  async function start() {
    eligible = true;
    account = { status: "ACTIVE" };
    findUser = vi.fn(async (_id: string) => account);
    const http = createServer();
    server = new Server(http);
    registerExperimentalChatNamespace(server, { isEligible: () => eligible, findUser, checkIntervalMs: 30 });
    server.on("connection", (socket) => socket.on("default:ping", (ack: (result: string) => void) => ack("default")));
    await new Promise<void>((resolve, reject) => {
      http.once("error", reject);
      http.listen(0, "127.0.0.1", resolve);
    });
    url = "http://127.0.0.1:" + (http.address() as AddressInfo).port;
  }

  function client(namespace: string, accessToken?: string) {
    const socket = connectSocket(url + namespace, {
      auth: { token: accessToken }, transports: ["websocket"], forceNew: true,
      autoConnect: false, reconnection: false
    });
    clients.push(socket);
    return socket;
  }

  function open(socket: Socket) {
    return new Promise<void>((resolve, reject) => {
      socket.once("connect", resolve);
      socket.once("connect_error", reject);
      socket.connect();
    });
  }

  afterEach(async () => {
    clients.splice(0).forEach((socket) => socket.disconnect());
    await server?.close();
    server = undefined;
  });

  it("rejects missing, invalid, expired and password-revoked sessions", async () => {
    await start();
    for (const accessToken of [undefined, "invalid", token(-5)]) {
      await expect(open(client("/experimental-chat", accessToken))).rejects.toMatchObject({ data: { code: "INVALID_SESSION" } });
    }
    account = { status: "ACTIVE", passwordChangedAt: new Date(Date.now() + 1000) };
    await expect(open(client("/experimental-chat", token()))).rejects.toMatchObject({ data: { code: "ACCESS_DENIED" } });
    account = { status: "SUSPENDED" };
    await expect(open(client("/experimental-chat", token()))).rejects.toMatchObject({ data: { code: "ACCESS_DENIED" } });
  });

  it("rejects a disabled experiment or a user outside the allowlist", async () => {
    await start();
    eligible = false;
    await expect(open(client("/experimental-chat", token()))).rejects.toMatchObject({ data: { code: "ACCESS_DENIED" } });
    expect(findUser).not.toHaveBeenCalled();
  });

  it.each(["gate", "account", "password", "expiry"] as const)(
    "disconnects a connected socket on %s revocation without affecting the default namespace",
    async (reason) => {
      await start();
      const normal = client("");
      await open(normal);
      const experimental = normal.io.socket("/experimental-chat", {
        auth: { token: token(reason === "expiry" ? 3 : 60) }
      });
      clients.push(experimental);
      await open(experimental);
      const closed = new Promise<string>((resolve) => experimental.once("disconnect", resolve));
      if (reason === "gate") eligible = false;
      if (reason === "account") account = { status: "SUSPENDED" };
      if (reason === "password") account = { status: "ACTIVE", passwordChangedAt: new Date(Date.now() + 1000) };
      expect(await closed).toBe("io server disconnect");
      expect(await normal.timeout(1000).emitWithAck("default:ping")).toBe("default");
      expect(server?.of("/experimental-chat").sockets.size).toBe(0);
    }
  );

  it("clears periodic checks after the client logs out and disconnects", async () => {
    await start();
    const experimental = client("/experimental-chat", token());
    await open(experimental);
    experimental.disconnect();
    await vi.waitFor(() => expect(server?.of("/experimental-chat").sockets.size).toBe(0));
    findUser.mockClear();
    await new Promise((resolve) => setTimeout(resolve, 100));
    expect(findUser).not.toHaveBeenCalled();
  });
});

describe("experimental chat access helpers", () => {
  function fixture() {
    const group = { communityId, status: "ACTIVE", isDeleted: false, type: "STUDY" };
    const community = { status: "ACTIVE", isDeleted: false, owner: otherId };
    const deps = {
      isEligible: vi.fn(() => true),
      user: vi.fn(async (_id: string) => ({ status: "ACTIVE" })),
      community: vi.fn(async (_id: string) => community),
      group: vi.fn(async (_id: string) => group),
      membership: vi.fn<(community: string, user: string) => Promise<{ status: string; role: string } | null>>(
        async () => ({ status: "ACTIVE", role: "MEMBER" })
      ),
      isBlocked: vi.fn(async () => false)
    };
    const access = createExperimentalAccess(deps);
    return { deps, group, community, access, read: () => access.requireGroup(userId, communityId, groupId) };
  }

  it("distinguishes members, muted moderators and active managers", async () => {
    const { deps, community, read } = fixture();
    expect(await read()).toEqual({ canRead: true, canPost: true, canModerate: false });
    deps.membership.mockResolvedValue({ status: "MUTED", role: "MODERATOR" });
    expect(await read()).toEqual({ canRead: true, canPost: false, canModerate: false });
    deps.membership.mockResolvedValue({ status: "ACTIVE", role: "MODERATOR" });
    expect(await read()).toEqual({ canRead: true, canPost: true, canModerate: true });
    deps.membership.mockResolvedValue({ status: "ACTIVE", role: "MEMBER" });
    community.owner = userId;
    expect((await read()).canModerate).toBe(true);
  });

  it("rechecks membership on every operation including removal and suspension", async () => {
    const { deps, read } = fixture();
    await read();
    for (const status of ["LEFT", "SUSPENDED", "BANNED", "PENDING", "INVITED"]) {
      deps.membership.mockResolvedValue({ status, role: "OWNER" });
      await expect(read()).rejects.toMatchObject({ statusCode: 403 });
    }
    deps.membership.mockResolvedValue(null);
    await expect(read()).rejects.toMatchObject({ statusCode: 403 });
  });

  it.each(["mismatch", "archived group", "deleted group", "announcement", "archived community", "deleted community"])(
    "denies %s", async (caseName) => {
      const { group, community, read } = fixture();
      if (caseName === "mismatch") group.communityId = otherId;
      if (caseName === "archived group") group.status = "ARCHIVED";
      if (caseName === "deleted group") group.isDeleted = true;
      if (caseName === "announcement") group.type = "ANNOUNCEMENT";
      if (caseName === "archived community") community.status = "ARCHIVED";
      if (caseName === "deleted community") community.isDeleted = true;
      await expect(read()).rejects.toMatchObject({ statusCode: 403 });
    }
  );

  it("rejects blocked, inactive, ineligible and self DM pairs", async () => {
    const { deps, access } = fixture();
    await expect(access.requireDirectPair(userId, otherId)).resolves.toBeUndefined();
    deps.isBlocked.mockResolvedValueOnce(true);
    await expect(access.requireDirectPair(userId, otherId)).rejects.toMatchObject({ statusCode: 403 });
    deps.user.mockResolvedValueOnce({ status: "DEACTIVATED" });
    await expect(access.requireDirectPair(userId, otherId)).rejects.toMatchObject({ statusCode: 403 });
    deps.isEligible.mockReturnValueOnce(false);
    await expect(access.requireDirectPair(userId, otherId)).rejects.toMatchObject({ statusCode: 403 });
    await expect(access.requireDirectPair(userId, userId)).rejects.toMatchObject({ statusCode: 403 });
  });
});
