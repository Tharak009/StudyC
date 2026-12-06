import { createServer } from "node:http";
import express from "express";
import mongoose from "mongoose";
import { Server } from "socket.io";
import { errorMiddleware } from "../../src/middlewares/error.middleware.js";
import { createExperimentalChatRouter } from "../../src/modules/experimental-chat/routes.js";
import { publishDirectChange, startExperimentalChangeRelay } from "../../src/modules/experimental-chat/direct-socket.js";
import { registerExperimentalChatNamespace } from "../../src/modules/experimental-chat/socket.js";
import { sweepExperimentalAttachments } from "../../src/modules/experimental-chat/attachment-service.js";

async function start() {
  const uri = process.env.MONGODB_URI;
  const port = Number(process.env.PORT);
  if (!uri || !port || !/^mongodb:\/\/127\.0\.0\.1:\d+\//.test(uri)) throw new Error("Worker requires an isolated loopback MongoDB URI and port");
  await mongoose.connect(uri, { serverSelectionTimeoutMS: 10_000, autoIndex: false });
  const app = express();
  app.use(express.json({ limit: "1mb" }));
  const server = createServer(app);
  const io = new Server(server, { cors: { origin: true } });
  const namespace = registerExperimentalChatNamespace(io, { checkIntervalMs: 250 });
  let stopRelay: (() => Promise<void>) | undefined = startExperimentalChangeRelay(namespace);
  app.use("/api/experimental-chat/v1", createExperimentalChatRouter(undefined,
    (conversationId, sequence) => publishDirectChange(namespace, conversationId, sequence)));
  app.use(errorMiddleware);
  await new Promise<void>((resolve, reject) => {
    server.once("error", reject);
    server.listen(port, "127.0.0.1", resolve);
  });
  process.send?.({ type: "ready", port });
  process.on("message", async (message) => {
    if (message && typeof message === "object" && (message as { type?: string }).type === "relay-stop") {
      await stopRelay?.();
      stopRelay = undefined;
      process.send?.({ type: "relay-stopped", requestId: (message as { requestId?: string }).requestId });
      return;
    }
    if (message && typeof message === "object" && (message as { type?: string }).type === "relay-start") {
      stopRelay ??= startExperimentalChangeRelay(namespace);
      process.send?.({ type: "relay-started", requestId: (message as { requestId?: string }).requestId });
      return;
    }
    if (message && typeof message === "object" && (message as { type?: string }).type === "sweep") {
      const requestId = (message as { requestId?: string }).requestId;
      try {
        await sweepExperimentalAttachments();
        process.send?.({ type: "sweep-complete", requestId });
      } catch {
        process.send?.({ type: "sweep-failed", requestId });
      }
      return;
    }
    if (!message || typeof message !== "object" || (message as { type?: string }).type !== "stop") return;
    await stopRelay?.();
    await new Promise<void>((resolve) => io.close(() => resolve()));
    await mongoose.disconnect();
    process.exit(0);
  });
}

void start().catch((error: unknown) => {
  process.send?.({ type: "error", message: error instanceof Error ? error.message : "Worker startup failed" });
  process.exit(1);
});
