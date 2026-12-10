/**
 * build-core.mjs — 从 packages/core/rate-limiter.js（唯一来源）派生两个发布包所需文件
 * ==================================================================================
 *   1) packages/429-throttle-mcp/rate-limiter.js  → 指向 ../../core/rate-limiter.js 的相对符号链接（ESM）
 *   2) packages/dsh-throttle/lib/rate-limiter.cjs  → 同一实现转写为 CommonJS（供无 bundle 的原生 DSH 插件 require）
 *
 * 目的：消除核心限流逻辑的多份手工副本，任何修复只改 packages/core/rate-limiter.js，然后 `npm run build`。
 * Windows 下若无权创建符号链接，脚本会自动回退为复制文件（内容一致，只是失去"自动同步"特性）。
 */
import { readFile, writeFile, symlink, rm, copyFile, mkdir } from "node:fs/promises";
import { existsSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const root = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const SRC = resolve(root, "packages/core/rate-limiter.js");
const ESM_TARGET = resolve(root, "packages/429-throttle-mcp/rate-limiter.js");
const CJS_TARGET = resolve(root, "packages/dsh-throttle/lib/rate-limiter.cjs");

const source = await readFile(SRC, "utf8");

/** 在源码尾部追加 CJS 导出（与 ESM 的 export 语句并存时 CJS 解析器只看 module.exports） */
function toCjs(src) {
  const body = src.replace(/^export\s*{[^}]*};?\s*$/m, "").trimEnd();
  return (
    body +
    "\n\n/* 本文件由 scripts/build-core.mjs 从 packages/core/rate-limiter.js 自动生成，请勿直接编辑 */\n" +
    "module.exports = { RateLimiter, estimateTokens };\n"
  );
}

async function linkOrCopy() {
  await rm(ESM_TARGET, { force: true });
  try {
    await symlink(resolve(root, "packages/core/rate-limiter.js"), ESM_TARGET, "file");
    return "symlink";
  } catch {
    // Windows 无开发者模式 / 无权限时的回退：直接复制，保持内容一致
    await copyFile(SRC, ESM_TARGET);
    return "copy";
  }
}

await mkdir(dirname(CJS_TARGET), { recursive: true });
await writeFile(CJS_TARGET, toCjs(source), "utf8");

const mode = await linkOrCopy();
if (!existsSync(ESM_TARGET)) throw new Error("ESM 目标文件未生成: " + ESM_TARGET);

// --- 防漂移校验：ESM 派生副本必须与来源逐字节一致（回退为 copy 模式时才有意义） ---
const esmContent = await readFile(ESM_TARGET, "utf8");
if (esmContent !== source) {
  throw new Error(
    "[build-core] packages/429-throttle-mcp/rate-limiter.js 与 packages/core/rate-limiter.js 不一致，" +
      "请删除手工改动并重新运行 npm run build"
  );
}

console.log(`[build-core] 源: packages/core/rate-limiter.js`);
console.log(`[build-core] ESM: packages/429-throttle-mcp/rate-limiter.js (${mode})`);
console.log(`[build-core] CJS: packages/dsh-throttle/lib/rate-limiter.cjs (generated)`);
