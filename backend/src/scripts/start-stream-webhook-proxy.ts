import "dotenv/config";
import { startStreamWebhookOnlyProxy } from "../services/stream-webhook-only-proxy.js";

try {
  const server = startStreamWebhookOnlyProxy();
  const shutdown = (signal: string) => {
    console.info(`${signal} received. Closing webhook-only listener.`);
    server.close(() => process.exit(0));
    setTimeout(() => process.exit(1), 5_000).unref();
  };
  process.on("SIGINT", () => shutdown("SIGINT"));
  process.on("SIGTERM", () => shutdown("SIGTERM"));
} catch (error) {
  console.error(error instanceof Error ? error.message : "Could not start webhook-only listener");
  process.exitCode = 1;
}
