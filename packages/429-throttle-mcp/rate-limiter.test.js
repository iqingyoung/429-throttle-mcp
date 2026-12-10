/**
 * rate-limiter.test.js — RateLimiter 单元测试（node:test，零依赖）
 * 覆盖：滑动窗口滑动与释放、次数/token 拒绝与重试时间、超大单请求、
 *       updateLimits 只改其一不重置另一、estimateTokens 兜底、任务区间统计。
 * 运行：npm test
 */
import { test } from "node:test";
import assert from "node:assert/strict";
import { RateLimiter, estimateTokens } from "./rate-limiter.js";

/** 可推进的假时钟，避免测试真实等待 */
function fakeClock() {
  let now = 1_000_000;
  return {
    now: () => now,
    advance: (ms) => {
      now += ms;
    },
  };
}

test("滑动窗口：次数满后拒绝，等待最早记录过期后释放", () => {
  const c = fakeClock();
  const rl = new RateLimiter(3, 1_000_000, c.now);

  assert.equal(rl.tryConsume(10).allowed, true);
  c.advance(10_000);
  assert.equal(rl.tryConsume(10).allowed, true);
  c.advance(10_000);
  assert.equal(rl.tryConsume(10).allowed, true);

  const denied = rl.tryConsume(10);
  assert.equal(denied.allowed, false);
  assert.equal(denied.retryAfterMs, 40_000); // 最早一条还剩 40s 过期

  c.advance(40_100); // 越过最早记录的过期边界
  assert.equal(rl.tryConsume(10).allowed, true);
});

test("滑动窗口：token 超限拒绝，retryAfterMs 指向最早记录过期", () => {
  const c = fakeClock();
  const rl = new RateLimiter(100, 500, c.now);

  assert.equal(rl.tryConsume(300).allowed, true);
  c.advance(30_000);
  const denied = rl.tryConsume(300);
  assert.equal(denied.allowed, false);
  assert.match(denied.reason, /Token 上限/);
  assert.equal(denied.retryAfterMs, 30_000);

  c.advance(30_100); // 越过最早记录的过期边界
  assert.equal(rl.tryConsume(300).allowed, true);
});

test("超大单请求：超过每分钟 token 总额时立即专用拒绝，等待无效", () => {
  const rl = new RateLimiter(10, 1000, fakeClock().now);
  const r = rl.tryConsume(2000);
  assert.equal(r.allowed, false);
  assert.equal(r.oversize, true);
  assert.equal(r.retryAfterMs, 0);
  assert.match(r.reason, /减小请求体/);
});

test("consumeResponseTokens：追加到最近一次调用，窗口总和随之增长", () => {
  const c = fakeClock();
  const rl = new RateLimiter(10, 1000, c.now);
  assert.equal(rl.tryConsume(100).allowed, true);
  rl.consumeResponseTokens(250);
  assert.equal(rl.snapshot().rateLimit.tokens.used, 350);
});

test("updateLimits：只改一个参数时另一个保持当前值（而非启动默认）", () => {
  const rl = new RateLimiter(30, 750_000, fakeClock().now);
  rl.updateLimits(60, 1_500_000);
  rl.updateLimits(90); // 只改 calls
  assert.equal(rl.maxCalls, 90);
  assert.equal(rl.maxTokens, 1_500_000); // 不应回退到 750_000
  rl.updateLimits(undefined, 2_000_000); // 只改 tokens
  assert.equal(rl.maxCalls, 90);
  assert.equal(rl.maxTokens, 2_000_000);
});

test("estimateTokens：无空格长文本按字符数兜底，不再按 1 个词低估", () => {
  const compactJson = JSON.stringify({ data: "x".repeat(10_000) });
  const est = estimateTokens(compactJson);
  assert.ok(est >= compactJson.length / 4, `估算 ${est} 应至少为 字符数/4`);
  // 中文按字计，高于字符数/4 兜底
  const zh = "图表".repeat(100); // 200 个汉字
  assert.equal(estimateTokens(zh), Math.ceil(200 * 1.5));
  assert.equal(estimateTokens(""), 0);
});

test("beginTask/endTask：区间内统计与被拒计数正确", () => {
  const c = fakeClock();
  const rl = new RateLimiter(2, 10_000, c.now);

  const { taskId } = rl.beginTask("示例任务");
  assert.equal(rl.tryConsume(100).allowed, true);
  c.advance(1000);
  assert.equal(rl.tryConsume(100).allowed, true);
  assert.equal(rl.tryConsume(100).allowed, false); // 次数满
  rl.recordDuration(500);

  const report = rl.endTask(taskId, 2);
  assert.equal(report.calls, 2);
  assert.equal(report.tokens, 200);
  assert.equal(report.rejectedCalls, 1);
  assert.equal(report.wallClockMs, 1000);
  assert.equal(report.concurrency, 2);
  assert.match(report.note, /被本代理限流/);

  assert.deepEqual(rl.endTask("task-不存在"), { error: "TASK_NOT_FOUND", taskId: "task-不存在" });
});

test("snapshot：过期记录被清理，用量随之回落", () => {
  const c = fakeClock();
  const rl = new RateLimiter(5, 1000, c.now);
  rl.tryConsume(400);
  c.advance(61_000);
  assert.equal(rl.snapshot().rateLimit.tokens.used, 0);
});

// ------------------------------------------------------------------
// 单源一致性：本文件必须是 packages/core/rate-limiter.js 的派生副本。
// 若有人直接改这里而没改 core，下面的断言会失败，防止三份实现漂移。
// ------------------------------------------------------------------
import { readFile } from "node:fs/promises";
import { fileURLToPath } from "node:url";
import { dirname, resolve } from "node:path";

const here = dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = resolve(here, "../..");
const SOURCE = resolve(REPO_ROOT, "packages/core/rate-limiter.js");
const CJS_DERIVED = resolve(REPO_ROOT, "packages/dsh-throttle/lib/rate-limiter.cjs");

test("单源校验：MCP 包内 rate-limiter.js 与 core 来源逐字节一致", async () => {
  const [derived, source] = await Promise.all([
    readFile(resolve(here, "rate-limiter.js"), "utf8"),
    readFile(SOURCE, "utf8"),
  ]);
  assert.equal(
    derived,
    source,
    "packages/429-throttle-mcp/rate-limiter.js 已被手工改动；请改 packages/core/rate-limiter.js 后运行 npm run build"
  );
});

test("CJS 派生：dsh-throttle 的 rate-limiter.cjs 与 core 同源且行为一致", async () => {
  const { createRequire } = await import("node:module");
  const require = createRequire(import.meta.url);
  const cjsPath = CJS_DERIVED;
  const { RateLimiter: CjsLimiter } = require(cjsPath);
  // 行为对齐：同样的窗口拒绝逻辑
  let now = 1_000_000;
  const clock = () => now;
  const a = new RateLimiter(2, 10_000, clock);
  const b = new CjsLimiter(2, 10_000, clock);
  assert.equal(a.tryConsume(10).allowed, true);
  assert.equal(b.tryConsume(10).allowed, true);
  assert.equal(a.tryConsume(10).allowed, true);
  assert.equal(b.tryConsume(10).allowed, true);
  assert.equal(a.tryConsume(10).allowed, false);
  assert.equal(b.tryConsume(10).allowed, false);
  assert.equal(b.stats.upstreamRejectedCalls, 0);
});

test("上游 429 计数独立于本代理拦截计数", () => {
  const rl = new RateLimiter(10, 1000, fakeClock().now);
  assert.equal(rl.stats.rejectedCalls, 0);
  assert.equal(rl.stats.upstreamRejectedCalls, 0);
  rl.recordUpstreamReject();
  rl.tryConsume(100);
  rl.tryConsume(100);
  rl.tryConsume(100); // 未超限，不计 rejected
  assert.equal(rl.stats.upstreamRejectedCalls, 1);
  assert.equal(rl.snapshot().stats.upstreamRejectedCalls, 1);
});
