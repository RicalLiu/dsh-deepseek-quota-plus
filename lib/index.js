/**
 * dsh-deepseek-quota-plus — host half.
 *
 * 在 DSH Web 服务器上注册三条路由,供浏览器 widget 轮询:
 *
 *   GET  /api/deepseek-balance
 *        → { ok, balance, todayConsumed, todayConsumedSource, hasPlatformToken }
 *   GET  /api/deepseek-session-cost?sessionId=<id>
 *        → { ok, source, cost, costUsd, calls, inputTokens, cacheReadTokens,
 *            outputTokens, breakdown }
 *   POST /api/deepseek-set-platform-token  { token }
 *        → { ok }  (经 credentials 服务持久化平台 userToken)
 *
 * 数据来源(余额为官方 API;今日消费三级降级):
 *   1. official   配置了 DEEPSEEK_PLATFORM_TOKEN 时,查平台 dashboard 用量接口
 *                 (platform.deepseek.com/api/v0/usage/cost),取当日精确消费。
 *   2. estimate   无平台 token 时,按余额差值估算:
 *                 今日消费 = max(0, 当日开盘余额 − 当前余额),
 *                 状态持久化在 $DSH_HOME/storages/deepseek-quota-day.json。
 * 会话成本:订阅 session/event 实时计价,并按持久化日志全量回放(含安装前历史)。
 *
 * 基于 yingjunnan/dsh-deepseek-quota(MIT)重构:
 * - 网络层改用 Node fetch(静态插件运行在完整 Node 环境);
 * - 新增 DEEPSEEK_PLATFORM_TOKEN 的 UI 写入路由;
 * - UI 由 dsh-balance-plugin 风格的输入工具行入口驱动(见 lib/client.js)。
 *
 * 兼容性说明(适配 dsh 0.2.2):凭据引用只是 branded string,这里直接使用
 * 字符串字面量,避免为品牌函数引入运行期包依赖;整段会话费用通过
 * `sessionPersistence.open(id, 'read')` 读取持久化事件日志回放。
 */
import { homedir } from "node:os";
import { join, dirname } from "node:path";
import { mkdirSync, readFileSync, writeFileSync, renameSync } from "node:fs";
import { costOf, priceAt } from "./pricing.js";

const name = "dsh-deepseek-quota-plus";
const inject = ["credentials", "webServer"];

const PUBLIC_BASE_URL = "https://api.deepseek.com";
/** Environment override honored for parity with the llm-deepseek adapter. */
const BASE_URL_ENV = "DEEPSEEK_BASE_URL";
const CREDENTIAL_REF = "DEEPSEEK_API_KEY";
/** Optional platform session token (localStorage `userToken` of platform.deepseek.com). */
const PLATFORM_TOKEN_REF = "DEEPSEEK_PLATFORM_TOKEN";
const BALANCE_PATH = "/user/balance";
const ROUTE_PATH = "/api/deepseek-balance";
const SESSION_COST_ROUTE_PATH = "/api/deepseek-session-cost";
const SET_TOKEN_ROUTE_PATH = "/api/deepseek-set-platform-token";
const TIMEOUT_MS = 15000;
/** Daily-meter state file name inside `$DSH_HOME/storages`. */
const DAY_STATE_FILE = "deepseek-quota-day.json";
/** Platform usage (cost) endpoint: per-day cost for one month, filterable by date. */
const PLATFORM_USAGE_PATH = "/api/v0/usage/cost";
/** Default Platform origin; the account service may report another one. */
const PLATFORM_ORIGIN = "https://platform.deepseek.com";

const JSON_HEADERS = {
  "content-type": "application/json; charset=utf-8",
  "cache-control": "no-store"
};

function balanceUrl() {
  const base = process.env[BASE_URL_ENV] ?? PUBLIC_BASE_URL;
  return `${base.replace(/\/+$/, "")}${BALANCE_PATH}`;
}

function sendJson(res, status, body) {
  res.writeHead(status, JSON_HEADERS);
  res.end(JSON.stringify(body));
}

/** Extract a readable provider message from a DeepSeek error body. */
function providerMessage(text, status) {
  try {
    const parsed = JSON.parse(text);
    if (parsed && typeof parsed.error === "object" && parsed.error !== null && typeof parsed.error.message === "string") {
      return parsed.error.message;
    }
  } catch {}
  return `DeepSeek 接口返回 HTTP ${status}`;
}

/** Read the request body as text (for POST routes). */
function readBody(req) {
  return new Promise((resolve, reject) => {
    const chunks = [];
    req.on("data", (chunk) => chunks.push(chunk));
    req.on("end", () => resolve(Buffer.concat(chunks).toString("utf8")));
    req.on("error", reject);
  });
}

/** Whether the body declares a JSON content type (a cross-site form cannot). */
function isJsonContentType(value) {
  return typeof value === "string" && /^application\/json\b/i.test(value.trim());
}

/**
 * Whether a request may write: no `Origin` (a non-browser client) or an
 * `Origin` whose authority equals the request's `Host`.
 */
function isSameOriginRequest(req) {
  const origin = req.headers.origin;
  if (origin === void 0) return true;
  const host = req.headers.host;
  if (typeof origin !== "string" || typeof host !== "string") return false;
  try {
    return new URL(origin).host === host;
  } catch {
    return false;
  }
}

// ---- daily consumption: official platform source -------------------------

/** Local calendar day as `YYYY-MM-DD` (dashboard rows are keyed by date). */
function localDate(d = new Date()) {
  const y = d.getFullYear();
  const m = String(d.getMonth() + 1).padStart(2, "0");
  const day = String(d.getDate()).padStart(2, "0");
  return `${y}-${m}-${day}`;
}

/** Coerce a possibly-string number to a finite number, or NaN. */
function toFinite(value) {
  if (typeof value === "number") return Number.isFinite(value) ? value : NaN;
  if (typeof value === "string" && value.trim() !== "") {
    const n = Number(value);
    return Number.isFinite(n) ? n : NaN;
  }
  return NaN;
}

/**
 * The DSH account login as a Platform session, or `null` when signed out.
 * `getPlatformSession()` is the account service's Host-only read: it returns
 * the stored grant only for the configured Platform origin, so no manual token
 * is needed once the user signed in through the app.
 */
async function readAccountSession(ctx) {
  const account = ctx.get("deepseekAccount");
  if (account === void 0 || typeof account.getPlatformSession !== "function") return null;
  let session;
  try {
    session = await account.getPlatformSession();
  } catch (error) {
    ctx.logger.warn("dsh-deepseek-quota-plus: reading the DeepSeek account session failed");
    ctx.logger.warn(error);
    return null;
  }
  if (session === null || session === void 0) return null;
  if (typeof session.token !== "string" || session.token === "") return null;
  return {
    token: session.token,
    origin: typeof session.origin === "string" && session.origin !== "" ? session.origin : PLATFORM_ORIGIN,
    scheme: "account"
  };
}

/**
 * The platform session to read official usage with: the app's account login
 * first, then a manually stored `DEEPSEEK_PLATFORM_TOKEN`.
 * @returns `{ token, origin, scheme }`, or `null` when neither is available.
 */
async function resolvePlatformSession(ctx) {
  const account = await readAccountSession(ctx);
  if (account !== null) return account;
  const hit = await ctx.credentials.resolve(PLATFORM_TOKEN_REF);
  if (hit === void 0 || typeof hit.value !== "string" || hit.value === "") return null;
  return { token: hit.value, origin: PLATFORM_ORIGIN, scheme: "manual" };
}

/**
 * Request headers for the usage endpoint. A DSH account grant authenticates
 * with `x-dsh-auth-token`; a manually copied browser `userToken` keeps the
 * dashboard's bearer scheme.
 */
function usageHeaders(session) {
  if (session.scheme === "account") {
    return { accept: "application/json", "x-dsh-auth-token": session.token };
  }
  return {
    accept: "application/json",
    authorization: `Bearer ${session.token}`,
    "x-app-version": "1.0.0",
    origin: PLATFORM_ORIGIN,
    referer: `${PLATFORM_ORIGIN}/usage`
  };
}

/**
 * Fetch today's official cost from the DeepSeek platform dashboard API.
 * Response envelope: `{ code: 0, data: { biz_code: 0, biz_data: { days: [
 *   { date: "YYYY-MM-DD", data: [ { usage: [ { cost|amount, ... } ] } ] }
 * ] } } }`. Parsing is defensive against renamed fields; returns `null` when
 * the shape differs or today's row is absent (caller falls back).
 */
async function fetchPlatformTodayCost(session) {
  const now = new Date();
  const base = session.origin.replace(/\/+$/, "");
  const url = `${base}${PLATFORM_USAGE_PATH}?month=${now.getMonth() + 1}&year=${now.getFullYear()}`;
  const response = await fetch(url, {
    headers: usageHeaders(session),
    signal: AbortSignal.timeout(TIMEOUT_MS)
  });
  if (!response.ok) throw new Error(`DeepSeek 平台用量接口返回 HTTP ${response.status}`);
  const body = await response.json();
  const biz = body && typeof body === "object" ? body.data : void 0;
  if (body?.code !== 0 || biz === void 0 || biz.biz_code !== 0) {
    const code = body?.code ?? biz?.biz_code;
    if (code === 40002 || code === 40003) {
      throw new Error(session.scheme === "account"
        ? "DeepSeek 账号登录已失效：请在 设置 → 账号 重新登录"
        : "DEEPSEEK_PLATFORM_TOKEN 已过期：请重新登录 platform.deepseek.com 并更新 userToken");
    }
    throw new Error(`DeepSeek 平台用量接口错误 (code ${code ?? "unknown"})`);
  }
  const bizData = biz.biz_data;
  const container = Array.isArray(bizData) ? bizData[0] : bizData;
  const days = container && typeof container === "object" ? container.days : void 0;
  if (!Array.isArray(days)) return null;
  const today = localDate();
  const entry = days.find((d) => d && d.date === today);
  if (!entry || !Array.isArray(entry.data)) return null;
  let total = 0;
  for (const modelEntry of entry.data) {
    if (!modelEntry || typeof modelEntry !== "object" || !Array.isArray(modelEntry.usage)) continue;
    for (const u of modelEntry.usage) {
      if (!u || typeof u !== "object") continue;
      const value = toFinite(u.cost ?? u.amount);
      if (Number.isFinite(value)) total += value;
    }
  }
  return Math.round(total * 100) / 100;
}

// ---- daily consumption: balance-delta estimate ---------------------------

/** Absolute path of the daily-meter state file. Prefers `$DSH_HOME`, then default home. */
function dayStatePath() {
  const home = process.env.DSH_HOME ?? join(homedir(), ".dsh");
  return join(home, "storages", DAY_STATE_FILE);
}

/** Read the persisted meter state; `null` when absent or malformed. */
function loadDayState(path) {
  try {
    const parsed = JSON.parse(readFileSync(path, "utf8"));
    if (
      parsed !== null &&
      typeof parsed === "object" &&
      typeof parsed.date === "string" &&
      typeof parsed.opening === "number" &&
      typeof parsed.last === "number"
    ) {
      return parsed;
    }
  } catch {}
  return null;
}

/** Persist the meter state (best-effort; a failure just resets the meter). */
function saveDayState(path, state) {
  try {
    mkdirSync(dirname(path), { recursive: true });
    const tmp = `${path}.tmp`;
    writeFileSync(tmp, JSON.stringify(state), "utf8");
    renameSync(tmp, path);
  } catch {}
}

/**
 * Advance the daily meter with one observed balance and return today's
 * consumption estimate (`max(0, opening − balance)`, rounded to cents), or
 * `null` when the balance is unusable. Day-opening estimate for a fresh day:
 * the last balance observed on the previous day (falls back to the current
 * balance, i.e. zero consumption, when no history exists).
 */
function computeTodayConsumed(balance) {
  if (!Number.isFinite(balance)) return null;
  const path = dayStatePath();
  const today = localDate();
  const stored = loadDayState(path);
  const opening = stored !== null && stored.date === today ? stored.opening : (stored !== null ? stored.last : balance);
  saveDayState(path, { date: today, opening, last: balance });
  const consumed = Math.max(0, opening - balance);
  return Math.round(consumed * 100) / 100;
}

// ---- session cost --------------------------------------------------------

/** Round a cost to 6 decimals for the wire (costs can be fractions of a cent). */
function roundCost(value) {
  return Math.round(value * 1e6) / 1e6;
}

/** Empty per-session cost record (flat sums + per-bucket token/cost pairs for the formula breakdown). */
function emptyCostRecord() {
  return {
    calls: 0,
    cost: 0,
    costUsd: 0,
    inputTokens: 0,
    cacheReadTokens: 0,
    outputTokens: 0,
    buckets: {
      input: { tokens: 0, cost: 0 },
      cacheRead: { tokens: 0, cost: 0 },
      output: { tokens: 0, cost: 0 }
    }
  };
}

/** Price one `assistant/message` event into a cost record (shared by live and replay paths). */
function priceEventInto(record, event) {
  const data = event.data;
  const usage = data?.usage;
  if (usage === void 0 || usage === null) return false;
  if (typeof usage.outputTokens !== "number" && typeof usage.inputTokens !== "number") return false;
  const source = data.message?.source;
  const model = typeof source?.model === "string" ? source.model : "unknown";
  const unit = priceAt(model, event.time ?? Date.now());
  const sample = costOf(usage, unit);
  record.calls += 1;
  record.cost += sample.cost;
  record.costUsd += sample.costUsd;
  record.inputTokens += sample.inputTokens;
  record.cacheReadTokens += sample.cacheReadTokens;
  record.outputTokens += sample.outputTokens;
  // 分桶累计(按每条消息的实际单价),供"计算公式"明细展示。
  record.buckets.input.tokens += sample.inputTokens;
  record.buckets.input.cost += (sample.inputTokens * unit.cny.input) / 1e6;
  record.buckets.cacheRead.tokens += sample.cacheReadTokens;
  record.buckets.cacheRead.cost += (sample.cacheReadTokens * unit.cny.cacheRead) / 1e6;
  record.buckets.output.tokens += sample.outputTokens;
  record.buckets.output.cost += (sample.outputTokens * unit.cny.output) / 1e6;
  return true;
}

/**
 * Build the formula breakdown for one cost record: per bucket `{ label, tokens,
 * rate, subtotal }`, where `rate` is the EFFECTIVE blended price (¥/M) — the
 * exact `subtotal / tokens × 1e6` so `tokens × rate = subtotal` holds for the
 * displayed formula. Zero-token buckets are kept with rate 0.
 */
function breakdownOf(record) {
  const parts = [
    { label: "输入(未命中)", key: "input" },
    { label: "缓存命中", key: "cacheRead" },
    { label: "输出", key: "output" }
  ];
  return parts.map(({ label, key }) => {
    const bucket = record.buckets[key];
    const tokens = bucket.tokens;
    const subtotal = bucket.cost;
    const rate = tokens > 0 ? roundCost((subtotal / tokens) * 1e6) : 0;
    return { label, tokens, rate, subtotal: roundCost(subtotal) };
  });
}

/** Min interval between log re-decodings of the same session (avoids churn during active turns). */
const REPLAY_MIN_INTERVAL_MS = 2000;

/** Whole-session log replay cache: sessionId -> { revision, calls, cost, ..., at }. */
const logCostCache = new Map();

/**
 * Replay a session's persisted log and price EVERY assistant/message event, so
 * the reported cost covers the whole conversation (including messages that
 * happened before this plugin loaded — the live in-memory ledger alone would
 * undercount after a restart).
 *
 * The store is addressed through the `sessionPersistence` service: `stat`
 * gives an opaque revision for one stored session, and a `read` handle yields
 * the validated event log, which contains the same `assistant/message` events
 * that were appended live. Results are cached per session by that revision,
 * with a short minimum re-decode interval.
 */
async function replaySessionCost(ctx, sessionId) {
  const persistence = ctx.get("sessionPersistence");
  if (
    persistence === void 0 ||
    typeof persistence.stat !== "function" ||
    typeof persistence.open !== "function"
  ) {
    return null;
  }
  let snapshot;
  try {
    snapshot = await persistence.stat(sessionId);
  } catch {
    return null;
  }
  if (snapshot === void 0 || snapshot === null) return null;
  const revision = String(snapshot.revision);
  const cached = logCostCache.get(sessionId);
  if (cached !== void 0) {
    if (cached.revision === revision) return cached;
    if (Date.now() - cached.at < REPLAY_MIN_INTERVAL_MS) return cached;
  }
  let handle;
  try {
    handle = await persistence.open(sessionId, "read");
    const slice = await handle.read();
    const events = Array.isArray(slice?.events) ? slice.events : [];
    const record = emptyCostRecord();
    for (const event of events) {
      if (event === null || typeof event !== "object" || event.type !== "assistant/message") continue;
      try {
        priceEventInto(record, event);
      } catch {
        // one malformed message must not fail the whole replay
      }
    }
    const result = { ...record, revision, at: Date.now() };
    logCostCache.set(sessionId, result);
    return result;
  } catch {
    return null;
  } finally {
    try {
      await handle?.close();
    } catch {
      // closing a read handle has no failure worth surfacing
    }
  }
}

// ---- plugin body ---------------------------------------------------------

function apply(ctx) {
  // ---- current-conversation cost ledger ----------------------------------
  // 订阅 session/event 实时累计(覆盖尚未落盘的进行中消息);查询时优先用
  // 全量日志回放(replaySessionCost)以获得包含重启前历史的整段会话费用。
  const bySession = new Map();

  ctx.on("session/event", (session, event) => {
    try {
      if (event?.type !== "assistant/message") return;
      let record = bySession.get(session.id);
      if (record === void 0) {
        record = { ...emptyCostRecord(), updatedAt: 0 };
        bySession.set(session.id, record);
      }
      priceEventInto(record, event);
      record.updatedAt = event.time ?? Date.now();
    } catch (error) {
      ctx.logger.warn("dsh-deepseek-quota-plus: failed to price an assistant/message event");
      ctx.logger.warn(error);
    }
  });

  // 余额 + 今日消费:GET /api/deepseek-balance
  ctx.effect(
    () => ctx.webServer.register({
      kind: "exact",
      path: ROUTE_PATH,
      handler: async (req, res) => {
        try {
          const hit = await ctx.credentials.resolve(CREDENTIAL_REF);
          if (hit === void 0) {
            sendJson(res, 503, {
              ok: false,
              error: "no-api-key",
              message: "未配置 DEEPSEEK_API_KEY：请在 设置 → 模型 中填写 DeepSeek API Key。"
            });
            return;
          }
          const response = await fetch(balanceUrl(), {
            headers: {
              Authorization: `Bearer ${hit.value}`,
              Accept: "application/json"
            },
            signal: AbortSignal.timeout(TIMEOUT_MS)
          });
          const text = await response.text();
          if (!response.ok) {
            sendJson(res, response.status, {
              ok: false,
              error: "provider",
              message: providerMessage(text, response.status)
            });
            return;
          }
          let body = null;
          try {
            body = JSON.parse(text);
          } catch {}
          const total = body && Array.isArray(body.balance_infos) ? Number(body.balance_infos[0]?.total_balance) : NaN;

          // Today's consumption: official platform data first (from the DSH
          // account login, else a manually stored token), then the
          // balance-delta estimate.
          let todayConsumed = null;
          let todayConsumedSource = "estimate";
          const accountSession = await readAccountSession(ctx);
          const manualHit = await ctx.credentials.resolve(PLATFORM_TOKEN_REF);
          const hasPlatformToken = manualHit !== void 0 && typeof manualHit.value === "string" && manualHit.value !== "";
          const platformSession = accountSession !== null
            ? accountSession
            : hasPlatformToken
              ? { token: manualHit.value, origin: PLATFORM_ORIGIN, scheme: "manual" }
              : null;
          let platformError = null;
          if (platformSession !== null) {
            try {
              const official = await fetchPlatformTodayCost(platformSession);
              if (official !== null) {
                todayConsumed = official;
                todayConsumedSource = "official";
              } else {
                ctx.logger.warn("dsh-deepseek-quota-plus: platform usage returned no today row; falling back to the balance-delta estimate");
              }
            } catch (error) {
              platformError = error instanceof Error ? error.message : String(error);
              ctx.logger.warn("dsh-deepseek-quota-plus: platform usage fetch failed; falling back to the balance-delta estimate");
              ctx.logger.warn(error);
            }
          }
          if (todayConsumedSource !== "official" && Number.isFinite(total)) {
            todayConsumed = computeTodayConsumed(total);
          }

          const info = body && Array.isArray(body.balance_infos) ? body.balance_infos[0] ?? {} : {};
          sendJson(res, 200, {
            ok: true,
            balance: {
              is_available: body?.is_available === true,
              currency: typeof info.currency === "string" ? info.currency : "CNY",
              totalBalance: toFinite(info.total_balance),
              toppedUpBalance: toFinite(info.topped_up_balance),
              grantedBalance: toFinite(info.granted_balance)
            },
            todayConsumed,
            todayConsumedSource,
            /** Official data came from the app's account login, not a pasted token. */
            signedIn: accountSession !== null,
            /** A manually stored browser userToken exists (legacy fallback). */
            hasPlatformToken,
            platformError,
            refreshedAt: new Date().toISOString()
          });
        } catch (error) {
          ctx.logger.warn("dsh-deepseek-quota-plus: failed to fetch DeepSeek balance");
          ctx.logger.warn(error);
          sendJson(res, 502, {
            ok: false,
            error: "fetch-failed",
            message: error instanceof Error ? error.message : String(error)
          });
        }
      }
    }),
    "dsh-deepseek-quota-plus: balance route"
  );

  // 当前对话费用:GET /api/deepseek-session-cost?sessionId=<id>
  ctx.effect(
    () => ctx.webServer.register({
      kind: "exact",
      path: SESSION_COST_ROUTE_PATH,
      handler: async (req, res) => {
        try {
          const sessionId = new URL(req.url ?? "/", "http://x").searchParams.get("sessionId") ?? "";
          // 优先:全量日志回放(包含重启前的历史,与 dsh 会话统计同源)。
          // 兜底:实时内存记账(覆盖尚未落盘的进行中消息)。
          let record = null;
          let source = null;
          if (sessionId !== "") {
            const replay = await replaySessionCost(ctx, sessionId);
            if (replay !== null) {
              record = replay;
              source = "log";
            } else {
              const live = bySession.get(sessionId);
              if (live !== void 0) {
                record = live;
                source = "live";
              }
            }
          }
          if (record === null) {
            sendJson(res, 200, {
              ok: true,
              sessionId,
              cost: null,
              costUsd: null,
              calls: 0,
              inputTokens: 0,
              cacheReadTokens: 0,
              outputTokens: 0,
              breakdown: null
            });
            return;
          }
          sendJson(res, 200, {
            ok: true,
            sessionId,
            source,
            cost: roundCost(record.cost),
            costUsd: roundCost(record.costUsd),
            calls: record.calls,
            inputTokens: record.inputTokens,
            cacheReadTokens: record.cacheReadTokens,
            outputTokens: record.outputTokens,
            breakdown: breakdownOf(record)
          });
        } catch (error) {
          ctx.logger.warn("dsh-deepseek-quota-plus: session-cost lookup failed");
          ctx.logger.warn(error);
          sendJson(res, 500, { ok: false, error: "internal", message: "internal error" });
        }
      }
    }),
    "dsh-deepseek-quota-plus: session cost route"
  );

  // 保存平台 userToken:POST /api/deepseek-set-platform-token { token }
  ctx.effect(
    () => ctx.webServer.register({
      kind: "exact",
      path: SET_TOKEN_ROUTE_PATH,
      handler: async (req, res) => {
        try {
          // 该路由是 webServer 上的精确路由,优先于应用自身对 /api 前缀的登录态
          // 校验,因此这里自带两道最小防线:只接受 JSON 正文(浏览器跨站表单只能
          // 发 text/plain,且 application/json 需要预检),以及 Origin 与应用同源。
          if (!isSameOriginRequest(req) || !isJsonContentType(req.headers["content-type"])) {
            sendJson(res, 403, { ok: false, error: "forbidden", message: "仅接受同源的同 JSON 请求" });
            return;
          }
          const bodyText = await readBody(req);
          let parsed = null;
          try {
            parsed = JSON.parse(bodyText);
          } catch {}
          const token = parsed && typeof parsed.token === "string" ? parsed.token.trim() : "";
          if (token === "") {
            sendJson(res, 400, { ok: false, error: "bad-input", message: "token 不能为空" });
            return;
          }
          await ctx.credentials.set(PLATFORM_TOKEN_REF, token);
          sendJson(res, 200, { ok: true });
        } catch (error) {
          ctx.logger.warn("dsh-deepseek-quota-plus: failed to store platform token");
          ctx.logger.warn(error);
          sendJson(res, 500, { ok: false, error: "set-failed", message: error instanceof Error ? error.message : String(error) });
        }
      }
    }),
    "dsh-deepseek-quota-plus: set platform token route"
  );
}

export { name, inject, apply };
