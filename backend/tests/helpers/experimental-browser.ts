import { spawn } from "node:child_process";
import { once } from "node:events";
import { existsSync } from "node:fs";
import { setTimeout as delay } from "node:timers/promises";

type Packet = { id?: number; result?: unknown; error?: { message: string } };

export async function waitForBrowser<T>(label: string, check: () => Promise<T>, timeout = 15_000): Promise<NonNullable<T>> {
  const end = Date.now() + timeout;
  while (Date.now() < end) {
    const result = await check();
    if (result) return result;
    await delay(90);
  }
  throw new Error(`Browser check timed out: ${label}`);
}

export function chromiumExecutable() {
  const paths = [process.env.EXPERIMENTAL_BROWSER_BINARY, "C:/Program Files/Google/Chrome/Application/chrome.exe",
    "C:/Program Files (x86)/Microsoft/Edge/Application/msedge.exe", "/usr/bin/chromium", "/usr/bin/google-chrome"];
  const executable = paths.find((path): path is string => Boolean(path && existsSync(path)));
  if (!executable) throw new Error("Set EXPERIMENTAL_BROWSER_BINARY to an installed Chromium browser.");
  return executable;
}

export async function startBrowser(profile: string, port: number) {
  const child = spawn(chromiumExecutable(), ["--headless=new", "--remote-debugging-address=127.0.0.1", "--remote-debugging-port=0",
    `--user-data-dir=${profile}`, "--no-first-run", "--disable-background-networking", "--disable-component-update",
    "--disable-sync", "--no-proxy-server", "--disable-breakpad", "--disable-crash-reporter", "--use-fake-device-for-media-stream", "--use-fake-ui-for-media-stream",
    "--disable-background-timer-throttling", "--disable-renderer-backgrounding", "--disable-backgrounding-occluded-windows",
    `--host-resolver-rules=MAP * ~NOTFOUND, EXCLUDE 127.0.0.1`, "about:blank"],
  { stdio: ["ignore", "ignore", "pipe"], windowsHide: true });
  let socket: WebSocket | undefined;
  async function close(graceful = false) {
    socket?.close();
    if (child.exitCode !== null || child.signalCode !== null) return;
    const done = once(child, "exit");
    if (graceful && await Promise.race([done.then(() => true), delay(3_000).then(() => false)])) return;
    child.kill();
    await Promise.race([done, delay(2_500)]);
  }
  try {
    let endpoint: string | undefined;
    let launchError: string | undefined;
    child.on("error", (error: NodeJS.ErrnoException) => { launchError = error.code ?? "spawn error"; });
    child.stderr?.on("data", (data: Buffer) => {
      endpoint ??= /DevTools listening on (ws:\/\/127\.0\.0\.1:\d+\/devtools\/browser\/[^\s]+)/.exec(data.toString())?.[1];
    });
    socket = new WebSocket(await waitForBrowser("Chromium debugger to start", async () => {
      if (launchError || child.exitCode !== null || child.signalCode !== null) {
        throw new Error(`Chromium exited before opening the debugger (${launchError ?? child.signalCode ?? child.exitCode})`);
      }
      return endpoint;
    }));
    await Promise.race([once(socket, "open"), delay(5_000).then(() => { throw new Error("Debugger connection timed out"); })]);
    const connection = socket;
    let nextId = 0;
    const pending = new Map<number, (packet: Packet) => void>();
    connection.addEventListener("message", (event) => {
      const packet = JSON.parse(String(event.data)) as Packet;
      if (packet.id !== undefined) pending.get(packet.id)?.(packet);
    });
    async function call<T = Record<string, unknown>>(method: string, params = {}, sessionId?: string): Promise<T> {
      const id = ++nextId;
      let timer: ReturnType<typeof setTimeout> | undefined;
      try {
        const response = await new Promise<Packet>((resolve, reject) => {
          timer = setTimeout(() => reject(new Error(`Debugger command timed out: ${method}`)), 9_000);
          pending.set(id, resolve);
          connection.send(JSON.stringify({ id, method, params, sessionId }));
        });
        if (response.error) throw new Error(`Debugger command failed: ${method}`);
        return response.result as T;
      } finally {
        clearTimeout(timer);
        pending.delete(id);
      }
    }

    async function context() {
      const { browserContextId } = await call<{ browserContextId: string }>("Target.createBrowserContext", {
        proxyServer: "http://127.0.0.1:1", proxyBypassList: "127.0.0.1"
      });
      const { targetId } = await call<{ targetId: string }>("Target.createTarget", { url: "about:blank", browserContextId });
      const { sessionId } = await call<{ sessionId: string }>("Target.attachToTarget", { targetId, flatten: true });
      const session = <T = Record<string, unknown>>(method: string, params = {}) => call<T>(method, params, sessionId);
      await session("Network.enable");
      await session("Page.enable");
      await session("Emulation.setFocusEmulationEnabled", { enabled: true });
      await session("Emulation.setDeviceMetricsOverride", { width: 1280, height: 1000, deviceScaleFactor: 1, mobile: false });
      async function evaluate<T>(expression: string) {
        const result = await session<{ result: { value: T }; exceptionDetails?: unknown }>("Runtime.evaluate", {
          expression, awaitPromise: true, returnByValue: true, userGesture: true
        });
        if (result.exceptionDetails) throw new Error("Browser operation threw");
        return result.result.value;
      }
      async function setInputFiles(selector: string, files: string[]) {
        const { root } = await session<{ root: { nodeId: number } }>("DOM.getDocument", { depth: 0 });
        const { nodeId } = await session<{ nodeId: number }>("DOM.querySelector", { nodeId: root.nodeId, selector });
        if (!nodeId) throw new Error(`Browser file input not found: ${selector}`);
        await session("DOM.setFileInputFiles", { nodeId, files });
      }
      return {
        evaluate,
        setInputFiles,
        async screenshot() {
          const { data } = await session<{ data: string }>("Page.captureScreenshot", { format: "png" });
          return Buffer.from(data, "base64");
        },
        async escape() {
          await session("Input.dispatchKeyEvent", { type: "rawKeyDown", key: "Escape", code: "Escape", windowsVirtualKeyCode: 27 });
          await session("Input.dispatchKeyEvent", { type: "keyUp", key: "Escape", code: "Escape", windowsVirtualKeyCode: 27 });
        },
        async navigate(path: string) {
          const url = new URL(path, `http://127.0.0.1:${port}`);
          if (url.origin !== `http://127.0.0.1:${port}`) throw new Error("Browser test only accepts its loopback fixture origin");
          const navigation = await session<{ errorText?: string }>("Page.navigate", { url: url.href });
          if (navigation.errorText) throw new Error(`Fixture navigation failed: ${navigation.errorText}`);
        },
        async network(offline: boolean, latency = 0, uploadThroughput = -1) {
          await session("Network.emulateNetworkConditions", { offline, latency, downloadThroughput: -1, uploadThroughput });
        },
        async setViewport(width: number, height: number) {
          await session("Emulation.setDeviceMetricsOverride", { width, height, deviceScaleFactor: 1, mobile: false });
        },
        foreground: () => call("Target.activateTarget", { targetId }),
        dispose: () => call("Target.disposeBrowserContext", { browserContextId })
      };
    }
    return { context, close: async () => { await call("Browser.close").catch(() => {}); await close(true); } };
  } catch (error) {
    await close();
    throw error;
  }
}
