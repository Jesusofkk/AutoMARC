// Executor de testes unitarios de WebRTC e QR/session_id via esbuild + node:test.
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { createRequire } from "node:module";
import { spawnSync } from "node:child_process";

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const mobileCamDir = path.resolve(__dirname, "..");
const entryFile = path.resolve(__dirname, "rtc-and-qr.test.ts");

const require = createRequire(import.meta.url);
const vitePkgPath = require.resolve("vite/package.json", {
  paths: [mobileCamDir],
});
const viteRequire = createRequire(vitePkgPath);
const esbuild = viteRequire("esbuild");

const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), "marc-rtc-test-"));
const outfile = path.join(tempDir, "rtc-and-qr.bundle.mjs");

try {
  await esbuild.build({
    entryPoints: [entryFile],
    outfile,
    bundle: true,
    format: "esm",
    platform: "node",
    target: "node22",
    packages: "external",
  });

  const result = spawnSync(process.execPath, ["--test", outfile], {
    stdio: "inherit",
  });
  process.exitCode = result.status ?? 1;
} finally {
  fs.rmSync(tempDir, { recursive: true, force: true });
}
