/**
 * sync-version.mjs — 版本号单一来源同步
 * ======================================
 * 唯一权威版本写在 packages/core/version.json（当前 1.3.0，与已发布的 npm 1.3.0 对齐）。
 * 本脚本把它同步到：
 *   - package.json (root)
 *   - packages/429-throttle-mcp/package.json
 *   - packages/dsh-throttle/package.json
 *   - packages/429-throttle-mcp/server.js 的 McpServer({ version })
 * 然后由 `npm run build` 统一执行。任何版本号变更只改 packages/core/version.json。
 */
import { readFile, writeFile } from "node:fs/promises";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const root = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const VERSION_FILE = resolve(root, "packages/core/version.json");

const { version } = JSON.parse(await readFile(VERSION_FILE, "utf8"));
if (!/^\d+\.\d+\.\d+$/.test(version)) {
  throw new Error(`version.json 中的版本号非法: ${version}`);
}

// 1) 三个 package.json（含 core 自身，其版本同样由 version.json 驱动）
for (const rel of [
  "package.json",
  "packages/core/package.json",
  "packages/429-throttle-mcp/package.json",
  "packages/dsh-throttle/package.json",
]) {
  const p = resolve(root, rel);
  const j = JSON.parse(await readFile(p, "utf8"));
  j.version = version;
  await writeFile(p, JSON.stringify(j, null, 2) + "\n", "utf8");
  console.log(`[sync-version] ${rel} -> ${version}`);
}

// 2) server.js 的 McpServer version
const serverPath = resolve(root, "packages/429-throttle-mcp/server.js");
let src = await readFile(serverPath, "utf8");
const before = src;
src = src.replace(
  /(new McpServer\(\{[\s\S]*?version:\s*)"[^"]*"/,
  `$1"${version}"`
);
if (src === before && !src.includes(`version: "${version}"`)) {
  throw new Error("server.js 中未找到 McpServer 的 version 字段");
}
await writeFile(serverPath, src, "utf8");
console.log(`[sync-version] packages/429-throttle-mcp/server.js McpServer.version -> ${version}`);
