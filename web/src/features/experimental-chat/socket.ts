import { useEffect, useState } from "react";
import { io, type Socket } from "socket.io-client";
import { tokenService } from "../../services/token.service";
import { useAuthStore } from "../../store/auth.store";

export type ExperimentalConnectionStatus = "connecting" | "connected" | "disconnected" | "error";

export function useExperimentalSocket(accountId: string, checkAccess: () => void, attempt: number) {
  const [status, setStatus] = useState<ExperimentalConnectionStatus>("connecting");
  const [connectedSocket, setConnectedSocket] = useState<Socket>();

  useEffect(() => {
    setConnectedSocket(undefined);
    setStatus("connecting");
    const origin = import.meta.env.VITE_SOCKET_URL || import.meta.env.VITE_API_URL || window.location.origin;
    let disposed = false;
    let activeToken: string | null = null;
    let socket: ReturnType<typeof io> | undefined;

    function close() {
      socket?.removeAllListeners();
      socket?.disconnect();
      socket = undefined;
      activeToken = null;
    }

    function connect() {
      if (disposed) return;
      const { user, isAuthenticated } = useAuthStore.getState();
      const token = tokenService.get();
      if (user?._id !== accountId || !isAuthenticated || !token) {
        close();
        setStatus("disconnected");
        return;
      }
      if (socket && activeToken === token) return;
      close();
      activeToken = token;
      setStatus("connecting");
      let connection: ReturnType<typeof io>;
      try {
        const base = new URL(origin, window.location.origin);
        connection = io(new URL("/experimental-chat", base).href, {
          autoConnect: false,
          forceNew: true,
          auth: { token },
          reconnectionAttempts: 5,
          reconnectionDelay: 1_000,
          reconnectionDelayMax: 10_000,
          randomizationFactor: 0.5,
          timeout: 8_000
        });
      } catch {
        setStatus("error");
        return;
      }
      socket = connection;
      connection.on("connect", () => {
        setConnectedSocket(connection);
        setStatus("connected");
      });
      connection.on("disconnect", (reason) => {
        setConnectedSocket(undefined);
        setStatus("disconnected");
        if (reason === "io server disconnect") checkAccess();
      });
      connection.on("connect_error", () => {
        setStatus("error");
        if (!connection.active) checkAccess();
      });
      connection.connect();
    }

    const unsubscribe = tokenService.subscribe(() => {
      close();
      setConnectedSocket(undefined);
      setStatus("disconnected");
      // Login writes the token before updating the auth store.
      queueMicrotask(connect);
    });
    // StrictMode's first effect cleanup runs before this microtask.
    queueMicrotask(connect);

    return () => {
      disposed = true;
      unsubscribe();
      close();
    };
  }, [accountId, checkAccess, attempt]);

  return { status, socket: connectedSocket };
}
