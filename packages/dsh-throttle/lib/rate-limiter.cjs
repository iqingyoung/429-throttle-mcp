/**
 * rate-limiter.js — 核心限流逻辑（唯一权威来源 / SINGLE SOURCE OF TRUTH）
 * =====================================================================
 * 滑动窗口日志算法，纯 JS，零依赖。
 *
 * 本文件是 monorepo 内限流逻辑的**唯一实现**，两个发布包都从这里派生：
 *   - packages/429-throttle-mcp/rate-limiter.js  （ESM，随 MCP 包发布，符号链接）
 *   - packages/dsh-throttle/lib/rate-limiter.cjs （CJS，随 DSH 插件发布，构建生成）
 * 需要重新生成派生文件时运行 `npm run build`（scripts/build-core.mjs）。
 * 请勿再手工同步三份副本——任何修复只改本文件，然后跑构建。
 *
 * 线程安全说明：
 *   Node.js 单线程事件循环，tryConsume() 是同步函数，
 *   多次并发调用在事件循环中天然串行化，不会出现竞态。
 */

class RateLimiter {
  /**
   * @param {number} maxCalls    每分钟最大调用次数
   * @param {number} maxTokens   每分钟最大 Token 数（请求体 + 响应体）
   * @param {() => number} [clock] 时间源，默认 Date.now（测试可注入假时钟）
   */
  constructor(maxCalls, maxTokens, clock) {
    this.maxCalls = maxCalls;
    this.maxTokens = maxTokens;
    this.windowMs = 60_000; // 60 秒滑动窗口
    this._now = clock || Date.now;

    /** @type {number[]} 每次调用的时间戳 */
    this.callTimestamps = [];
    /** @type {number[]} 每次调用消耗的 token 数（与 callTimestamps 等长） */
    this.tokenUsage = [];

    this.stats = {
      totalCalls: 0,
      totalTokens: 0,
      rejectedCalls: 0,
      upstreamRejectedCalls: 0,
      totalDurationMs: 0,
      startTime: this._now(),
    };
    this.latencySamples = [];
    this.tasks = new Map();
    this._taskSeq = 0;
  }

  /**
   * 尝试消费一次调用额度。
   * 此方法同步、原子 — 在单线程事件循环中不会被中断。
   *
   * @param {number} tokens 本次请求预估消耗的 token 数
   * @returns {{allowed: boolean, retryAfterMs?: number, reason?: string, current?: object}}
   */
  tryConsume(tokens) {
    const now = this._now();
    this._prune(now);

    // --- 单请求超窗：等待也无法腾出额度，直接专用错误，避免模型空转重试 ---
    if (tokens > this.maxTokens) {
      this.stats.rejectedCalls++;
      return {
        allowed: false,
        retryAfterMs: 0,
        oversize: true,
        reason: `单次请求预估 ${tokens} token，超过每分钟上限 ${this.maxTokens}，等待也无法通过，请减小请求体`,
        current: this._currentUsage(),
      };
    }

    // --- 检查调用次数 ---
    if (this.callTimestamps.length >= this.maxCalls) {
      const oldest = this.callTimestamps[0];
      const retryAfterMs = Math.max(0, oldest + this.windowMs - now);
      this.stats.rejectedCalls++;
      return {
        allowed: false,
        retryAfterMs,
        reason: `已达每分钟调用上限 ${this.maxCalls} 次`,
        current: this._currentUsage(),
      };
    }

    // --- 检查 token 用量 ---
    const currentTokens = this._sumTokens();
    if (currentTokens + tokens > this.maxTokens) {
      // 窗口内最早一条记录腾出后额度即可回收
      const oldestIdx = this.callTimestamps.length > 0 ? 0 : -1;
      const retryAfterMs =
        oldestIdx >= 0
          ? Math.max(0, this.callTimestamps[oldestIdx] + this.windowMs - now)
          : 0;
      this.stats.rejectedCalls++;
      return {
        allowed: false,
        retryAfterMs,
        reason: `已达每分钟 Token 上限 ${this.maxTokens}`,
        current: this._currentUsage(),
      };
    }

    // --- 通过：记录本次调用 ---
    this.callTimestamps.push(now);
    this.tokenUsage.push(tokens);
    this.stats.totalCalls++;
    this.stats.totalTokens += tokens;

    return { allowed: true };
  }

  /**
   * 记录响应体消耗的 token（在收到响应后追加）。
   * @param {number} tokens
   */
  consumeResponseTokens(tokens) {
    if (this.tokenUsage.length === 0) return;
    this.tokenUsage[this.tokenUsage.length - 1] += tokens;
    this.stats.totalTokens += tokens;
  }

  /** 记录一次上游平台返回 429 的次数（区别于本代理主动拦截） */
  recordUpstreamReject() {
    this.stats.upstreamRejectedCalls++;
  }

  /**
   * 记录一次实际 API 调用的耗时（毫秒），用于统计实际吞吐与平均时延。
   * @param {number} ms
   */
  recordDuration(ms) {
    if (typeof ms === "number" && ms >= 0) {
      this.stats.totalDurationMs += ms;
      this.latencySamples.push(ms);
      if (this.latencySamples.length > 50) this.latencySamples.shift();
    }
  }

  /** 平均单次调用时延（毫秒），样本不足时返回 0 */
  get avgLatencyMs() {
    if (this.latencySamples.length === 0) return 0;
    const sum = this.latencySamples.reduce((a, b) => a + b, 0);
    return Math.round(sum / this.latencySamples.length);
  }

  /** 当前累计统计的浅拷贝，用于任务前后 diff */
  _statsSnapshot() {
    return {
      totalCalls: this.stats.totalCalls,
      totalTokens: this.stats.totalTokens,
      rejectedCalls: this.stats.rejectedCalls,
      upstreamRejectedCalls: this.stats.upstreamRejectedCalls,
      totalDurationMs: this.stats.totalDurationMs,
    };
  }

  /**
   * 开启一个任务计时区间，返回 taskId 供 endTask 使用。
   * @param {string} [name]
   */
  beginTask(name) {
    this._taskSeq++;
    const taskId = "task-" + this._taskSeq;
    this.tasks.set(taskId, {
      id: taskId,
      name: name || "",
      startedAt: this._now(),
      snap: this._statsSnapshot(),
    });
    return { taskId, startedAt: this.tasks.get(taskId).startedAt };
  }

  /**
   * 结束任务计时区间，返回本次任务的复盘报告。
   * @param {string} taskId
   * @param {number} [concurrency] 假设每轮并发调用数（默认 1，即串行）
   */
  endTask(taskId, concurrency = 1) {
    const task = this.tasks.get(taskId);
    if (!task) return { error: "TASK_NOT_FOUND", taskId };
    this.tasks.delete(taskId);

    const end = this._statsSnapshot();
    const start = task.snap;
    const callsDelta = end.totalCalls - start.totalCalls;
    const tokensDelta = end.totalTokens - start.totalTokens;
    const rejectedDelta = end.rejectedCalls - start.rejectedCalls;
    const upstreamRejectedDelta =
      end.upstreamRejectedCalls - start.upstreamRejectedCalls;
    const apiTimeMs = end.totalDurationMs - start.totalDurationMs;
    const wallClockMs = this._now() - task.startedAt;

    const avgLat = this.avgLatencyMs;
    const estimatedSerialMs =
      callsDelta > 0 && avgLat > 0 ? callsDelta * avgLat : 0;

    let timeoutRound = null;
    if (callsDelta > 0) {
      const R = Math.max(1, concurrency);
      const callsRound = Math.ceil(this.maxCalls / R);
      const tokensPerRound = (tokensDelta / callsDelta) * R;
      const tokensRound =
        tokensPerRound > 0 ? Math.ceil(this.maxTokens / tokensPerRound) : Infinity;
      timeoutRound = Math.min(callsRound, tokensRound);
    }

    return {
      taskId,
      name: task.name,
      wallClockMs,
      apiTimeMs,
      calls: callsDelta,
      tokens: tokensDelta,
      rejectedCalls: rejectedDelta,
      upstreamRejectedCalls: upstreamRejectedDelta,
      estimatedSerialDurationMs: estimatedSerialMs,
      concurrency,
      timeoutRound:
        timeoutRound === null
          ? "未基于此任务估算"
          : Number.isFinite(timeoutRound)
          ? timeoutRound
          : "未达上限",
      note:
        rejectedDelta > 0
          ? `本次有 ${rejectedDelta} 次被本代理限流（RATE_LIMIT_EXCEEDED），非上游 429。`
          : upstreamRejectedDelta > 0
          ? `本次未被本代理限流，但有 ${upstreamRejectedDelta} 次上游平台 429，需查平台配额。`
          : "本任务未被本代理限流；若仍见 429，来自上游平台配额。",
    };
  }

  /** 清理滑动窗口外的旧记录 */
  _prune(now) {
    const cutoff = now - this.windowMs;
    while (this.callTimestamps.length && this.callTimestamps[0] < cutoff) {
      this.callTimestamps.shift();
      this.tokenUsage.shift();
    }
  }

  /** 当前窗口内 token 总和 */
  _sumTokens() {
    let sum = 0;
    for (const t of this.tokenUsage) sum += t;
    return sum;
  }

  /** 当前用量快照（不含队列计数器，避免用户焦虑） */
  _currentUsage() {
    return {
      calls: {
        used: this.callTimestamps.length,
        max: this.maxCalls,
        remaining: Math.max(0, this.maxCalls - this.callTimestamps.length),
      },
      tokens: {
        used: this._sumTokens(),
        max: this.maxTokens,
        remaining: Math.max(0, this.maxTokens - this._sumTokens()),
      },
    };
  }

  /**
   * 获取公开快照（供 get_rate_limit_status 工具返回）。
   * @returns {object}
   */
  snapshot() {
    const now = this._now();
    this._prune(now);
    const usage = this._currentUsage();

    let recommendation;
    if (usage.calls.remaining <= 3) {
      recommendation = "⚠️ 调用额度紧张，建议放慢节奏";
    } else if (usage.tokens.remaining < this.maxTokens * 0.1) {
      recommendation = "⚠️ Token 额度紧张，建议减小单次请求体";
    } else {
      recommendation = "✅ 额度充足";
    }

    return {
      rateLimit: usage,
      limits: {
        maxCallsPerMinute: this.maxCalls,
        maxTokensPerMinute: this.maxTokens,
      },
      windowMs: this.windowMs,
      stats: {
        totalCalls: this.stats.totalCalls,
        totalTokens: this.stats.totalTokens,
        rejectedCalls: this.stats.rejectedCalls,
        upstreamRejectedCalls: this.stats.upstreamRejectedCalls,
        totalDurationMs: this.stats.totalDurationMs,
        avgLatencyMs: this.avgLatencyMs,
        uptime: Math.floor((this._now() - this.stats.startTime) / 1000),
      },
      recommendation,
    };
  }

  /**
   * 动态调整限流参数（对应 set_rate_limit 工具 / 滑块调节）。
   * 传 undefined 的参数保持当前值不变（「只改其一」的语义下沉到核心类）。
   * @param {number} [maxCalls]
   * @param {number} [maxTokens]
   */
  updateLimits(maxCalls, maxTokens) {
    if (maxCalls !== undefined) this.maxCalls = maxCalls;
    if (maxTokens !== undefined) this.maxTokens = maxTokens;
  }
}

/**
 * 粗略 token 估算。
 * 中文按 1.5 token/字，英文按 0.75 token/词；另取「字符数/4」兜底，
 * 防止无空格长文本（Base64、紧凑 JSON）被按 1 个词严重低估。
 * 若上游响应自带 usage.total_tokens，应优先用真实值（见各适配层的 usage 回填）。
 *
 * @param {string} text
 * @returns {number}
 */
function estimateTokens(text) {
  if (!text) return 0;
  const chineseChars = (text.match(/[\u4e00-\u9fa5]/g) || []).length;
  const otherWords = text
    .replace(/[\u4e00-\u9fa5]/g, " ")
    .trim()
    .split(/\s+/)
    .filter(Boolean).length;
  const byWords = chineseChars * 1.5 + otherWords * 0.75;
  const byChars = text.length / 4;
  return Math.ceil(Math.max(byWords, byChars));
}

/* 本文件由 scripts/build-core.mjs 从 packages/core/rate-limiter.js 自动生成，请勿直接编辑 */
module.exports = { RateLimiter, estimateTokens };
