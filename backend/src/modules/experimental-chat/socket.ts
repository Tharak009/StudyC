import type { Server, Socket } from "socket.io";
import { isOriginAllowed } from "../../config/cors.js";
import { USER_STATUS } from "../../constants/user-status.js";
import { userRepository } from "../../repositories/user.repository.js";
import { verifyAccessToken } from "../../utils/tokens.js";
import { canUseExperimentalChat, isAccountId } from "./gate.js";
import { createExperimentalAccess } from "./access.js";
import { registerGroupSubscription } from "./group-subscription.js";
import { createDirectService } from "./direct-service.js";
import { registerDirectSockets } from "./direct-socket.js";
import { adjustChatGauge, countChatEvent } from "./diagnostics.js";

const SESSION_CHECK_INTERVAL_MS = 15_000;
const MAX_TIMER_MS = 2_147_483_647;

interface Session {
  userId: string;
  issuedAt: number;
  expiresAt: number;
}

function tokenFrom(socket: Socket): string | undefined {
  const token: unknown = socket.handshake.auth?.token;
  if (typeof token === "string") return token;
  const header = socket.handshake.headers.authorization;
  return header?.startsWith("Bearer ") ? header.slice(7).trim() : undefined;
}

function socketError(code: "ACCESS_DENIED" | "INVALID_SESSION" | "UNAVAILABLE" | "RATE_LIMITED") {
  if (code === "RATE_LIMITED") countChatEvent("rateLimited");
  return Object.assign(new Error("Experimental chat connection refused"), { data: { code } });
}

export function registerExperimentalChatNamespace(io: Server, {
  isEligible = canUseExperimentalChat,
  findUser = (id: string): Promise<{ status: string; passwordChangedAt?: Date } | null> => userRepository.findById(id),
  checkIntervalMs = SESSION_CHECK_INTERVAL_MS,
  readGroupAccess = createExperimentalAccess(undefined, isEligible).requireGroupAccess
} = {}) {
  const namespace = io.of("/experimental-chat");
  const sessions = new WeakMap<Socket, Session>();
  const connectedAccounts = new Map<string, number>();
  const attempts = new Map<string, { count: number; expiresAt: number }>();
  let nextAttemptPrune = 0;
  const connectDirect = registerDirectSockets(namespace, createDirectService(isEligible));

  async function isCurrent(session: Session): Promise<boolean> {
    if (!isEligible(session.userId) || Date.now() >= session.expiresAt) return false;
    const user = await findUser(session.userId);
    return user?.status === USER_STATUS.ACTIVE
      && (!user.passwordChangedAt || user.passwordChangedAt.getTime() <= session.issuedAt)
      && isEligible(session.userId)
      && Date.now() < session.expiresAt;
  }

  namespace.use(async (socket, next) => {
    if (!isOriginAllowed(socket.handshake.headers.origin)) return next(socketError("ACCESS_DENIED"));

    let session: Session;
    try {
      const token = tokenFrom(socket);
      if (!token || token.length > 4096) return next(socketError("INVALID_SESSION"));
      const payload = verifyAccessToken(token);
      if (payload.type !== "access" || typeof payload.sub !== "string" || !isAccountId(payload.sub)
        || typeof payload.iat !== "number" || typeof payload.exp !== "number") {
        return next(socketError("INVALID_SESSION"));
      }
      session = { userId: payload.sub.toLowerCase(), issuedAt: payload.iat * 1000, expiresAt: payload.exp * 1000 };
    } catch {
      return next(socketError("INVALID_SESSION"));
    }

    try {
      if (!isEligible(session.userId)) return next(socketError("ACCESS_DENIED"));
      const now = Date.now();
      if (now >= nextAttemptPrune) {
        for (const [id, counter] of attempts) if (counter.expiresAt <= now) attempts.delete(id);
        nextAttemptPrune = now + 60_000;
      }
      const previous = attempts.get(session.userId);
      const counter = previous && previous.expiresAt > now ? previous : { count: 0, expiresAt: now + 60_000 };
      attempts.set(session.userId, counter);
      if (++counter.count > 30 || (connectedAccounts.get(session.userId) ?? 0) >= 4) return next(socketError("RATE_LIMITED"));
      if (!(await isCurrent(session))) return next(socketError("ACCESS_DENIED"));
      if ((connectedAccounts.get(session.userId) ?? 0) >= 4) return next(socketError("RATE_LIMITED"));
      sessions.set(socket, session);
      next();
    } catch {
      next(socketError("UNAVAILABLE"));
    }
  });

  namespace.on("connection", (socket) => {
    const session = sessions.get(socket);
    if (!session) {
      socket.disconnect(false);
      return;
    }
    sessions.delete(socket);
    const active = connectedAccounts.get(session.userId) ?? 0;
    if (active >= 4) { socket.disconnect(false); return; }
    connectedAccounts.set(session.userId, active + 1);
    adjustChatGauge("connections", 1);
    const revalidateGroup = registerGroupSubscription(socket, session.userId, () => isCurrent(session), readGroupAccess);
    const revalidateDirect = connectDirect(socket, session.userId, () => isCurrent(session));

    let checking = false;
    const revalidate = setInterval(() => {
      if (checking) return;
      checking = true;
      void isCurrent(session)
        .then(async (current) => {
          if (!socket.connected) return;
          if (!current) socket.disconnect(false);
          else await Promise.all([revalidateGroup(), revalidateDirect()]);
        })
        .catch(() => {
          if (socket.connected) socket.disconnect(false);
        })
        .finally(() => { checking = false; });
    }, checkIntervalMs);

    let expiry: ReturnType<typeof setTimeout>;
    const scheduleExpiry = () => {
      const remaining = session.expiresAt - Date.now();
      expiry = setTimeout(() => {
        if (Date.now() >= session.expiresAt) socket.disconnect(false);
        else scheduleExpiry();
      }, Math.max(0, Math.min(MAX_TIMER_MS, remaining)));
    };
    scheduleExpiry();

    socket.once("disconnect", () => {
      adjustChatGauge("connections", -1);
      const remaining = (connectedAccounts.get(session.userId) ?? 1) - 1;
      if (remaining) connectedAccounts.set(session.userId, remaining);
      else connectedAccounts.delete(session.userId);
      clearInterval(revalidate);
      clearTimeout(expiry);
    });
  });

  return namespace;
}
