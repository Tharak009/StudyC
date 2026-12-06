import type { Socket } from "socket.io";
import { ApiError } from "../../utils/api-error.js";
import type { experimentalChatAccess } from "./access.js";
import { experimentalGroupTarget, type ExperimentalGroupTarget } from "./contracts.js";

type ReadAccess = typeof experimentalChatAccess.requireGroupAccess;
type Ack = (result: { ok: true } | { ok: false; code: string }) => void;

function roomFor(target: ExperimentalGroupTarget) {
  return `exp-chat:group:${target.communityId}:${target.groupId}`;
}

export function registerGroupSubscription(socket: Socket, userId: string, isCurrent: () => Promise<boolean>, readAccess: ReadAccess) {
  let selection: { target: ExperimentalGroupTarget; room: string; access: Awaited<ReturnType<ReadAccess>> } | undefined;
  let queue = Promise.resolve();
  let pending = 0;
  let count = 0;
  let windowEnd = 0;

  async function leave() {
    const previous = selection;
    selection = undefined;
    if (previous) await socket.leave(previous.room);
  }

  function enqueue(operation: () => Promise<void>) {
    pending++;
    const work = queue.then(async () => {
      if (socket.connected) await operation();
    });
    queue = work.catch(() => {
      // Close this namespace if its room state can no longer be reconciled.
      socket.disconnect(false);
    }).finally(() => { pending--; });
    return queue;
  }

  function handle(kind: "subscribe" | "unsubscribe", payload: unknown, acknowledge: unknown) {
    const ack: Ack = typeof acknowledge === "function" ? acknowledge as Ack : () => {};
    if (Date.now() >= windowEnd) {
      windowEnd = Date.now() + 10_000;
      count = 0;
    }
    if (pending >= 8 && kind === "unsubscribe") {
      socket.disconnect(false);
      return;
    }
    if (kind === "subscribe" && (++count > 30 || pending >= 8)) {
      ack({ ok: false, code: "RATE_LIMITED" });
      return;
    }
    const parsed = experimentalGroupTarget.safeParse(payload);
    if (!parsed.success) {
      ack({ ok: false, code: "INVALID_GROUP" });
      return;
    }
    const target = parsed.data;
    const room = roomFor(target);
    void enqueue(async () => {
      if (kind === "unsubscribe") {
        if (selection?.room === room) await leave();
        ack({ ok: true });
        return;
      }

      await leave();
      let access: Awaited<ReturnType<ReadAccess>>;
      try {
        if (!(await isCurrent())) {
          ack({ ok: false, code: "ACCESS_DENIED" });
          socket.disconnect(false);
          return;
        }
        access = await readAccess(userId, target.communityId, target.groupId);
        if (!socket.connected) return;
      } catch (error) {
        ack({ ok: false, code: error instanceof ApiError && error.statusCode === 403 ? "ACCESS_DENIED" : "UNAVAILABLE" });
        return;
      }
      await socket.join(room);
      if (!socket.connected) {
        await socket.leave(room);
        return;
      }
      selection = { target, room, access };
      ack({ ok: true });
    });
  }

  socket.on("group:subscribe", (payload: unknown, ack: unknown) => handle("subscribe", payload, ack));
  socket.on("group:unsubscribe", (payload: unknown, ack: unknown) => handle("unsubscribe", payload, ack));
  socket.once("disconnect", () => { selection = undefined; });

  // Reuse the existing session check cadence. There is no group broadcast or
  // cached authorization for future operations while this check is pending.
  return async function revalidateGroup() {
    if (!selection) return;
    await enqueue(async () => {
      const current = selection;
      if (!current) return;
      const { target } = current;
      try {
        const access = await readAccess(userId, target.communityId, target.groupId);
        if (!socket.connected) return;
        const changed = access.membershipRole !== current.access.membershipRole
          || access.permissions.canPost !== current.access.permissions.canPost
          || access.permissions.canModerate !== current.access.permissions.canModerate;
        if (changed) {
          current.access = access;
          socket.emit("group:access-changed", { ...target, allowed: true });
        }
      } catch (error) {
        if (!socket.connected || !(error instanceof ApiError) || error.statusCode !== 403) return;
        await leave();
        socket.emit("group:access-changed", { ...target, allowed: false });
      }
    });
  };
}
