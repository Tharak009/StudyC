import { mkdir, mkdtemp, rmdir } from "node:fs/promises";
import { fileURLToPath } from "node:url";
import { build } from "vite";

const root = fileURLToPath(new URL("../", import.meta.url));
process.chdir(root);
const fixture = new URL("../../backend/.test-tmp/", import.meta.url);
await mkdir(fixture, { recursive: true });
const envDir = await mkdtemp(fileURLToPath(new URL("browser-env-", fixture)));
try {
  await build({
    root, envDir,
    define: Object.fromEntries(["VITE_API_URL", "VITE_SOCKET_URL", "VITE_STREAM_API_KEY"].map((key) => [
      `import.meta.env.${key}`, JSON.stringify("")
    ])),
    build: { outDir: fileURLToPath(new URL("phase10-browser-site/", fixture)), emptyOutDir: false, reportCompressedSize: false }
  });
} finally {
  await rmdir(envDir);
}
