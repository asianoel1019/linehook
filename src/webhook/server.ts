import { mkdirSync, writeFileSync } from "node:fs";
import { basename, resolve } from "node:path";
import { safeEqual } from "../safe-equal.js";
import crypto from "node:crypto";
import {
  addDeliveryRecord,
  allowHookDelivery,
  deleteHook,
  getDeliveryRecords,
  getHook,
  HOOK_ALERT_THRESHOLD,
  isHookNonceSeen,
  listHooks,
  matchesHookFilters,
  noteHookOutcome,
  recordHookDelivery,
  rememberHookNonce,
  renderTemplate as renderHookTemplate,
  updateDeliveryRecord,
  upsertHook,
  type HookConfig,
} from "../hooks.js";
import { runHookSkill } from "../messaging/hook-skill.js";
import express, { type ErrorRequestHandler, type NextFunction, type Request, type Response } from "express";
import QRCode from "qrcode";
import { config } from "../config.js";
import { logger } from "../logger.js";
import { getState } from "../state.js";
import { currentSettings, saveSettings } from "../settings.js";
import { getStats } from "../stats.js";
import { getTokenUsage } from "../token-stats.js";
import { listSkills, isBuiltinSkill, getSkill, restoreSkill, readHiddenSkills, reloadSkills } from "../skills/index.js";
import { installZip, listInstalled, uninstallSkill, compareVersions, hasSkillBackup, rollbackSkill, safeName, SKILL_API_VERSION, describePermissions } from "../skills/install.js";
import { readLibraryIndex, readLibraryZip } from "../skills/library.js";
import { getSkillDomains, getOutboundSkills, getOutboundStats } from "../net.js";
import { readTraces } from "../trace.js";
import { validateSkillConfig } from "../skills/validate.js";
import { readBackupBundle, restoreBackupBundle } from "../backup.js";
import { audit } from "../audit.js";
import { llmConfigFrom, listModels } from "../skills/llm.js";
import { isLang, type Lang } from "../i18n.js";
import {
  NotLoggedInError,
  TargetNotFoundError,
  type FlexInput,
  type LocationInput,
  type SendInput,
  type StickerInput,
} from "../line/client.js";
import type { IMessagingService, Platform } from "../messaging/types.js";
import type { SkillContext } from "../skills/types.js";
import { getService, listServices } from "../messaging/services.js";
import { parseQuietWindow, isQuietMinutes, findTriggerConflicts, predictConflictWinner } from "../messaging/dispatch.js";
import { effectiveTriggers } from "../skills/help.js";
import {
  pruneSchedulesMeta,
  setGlobalMute,
  setJobMuted,
  setQuietHours,
} from "../schedules-meta.js";
import { recordMetric, renderMetrics } from "../metrics.js";
import { getSkillJournals, getSkillUsage } from "../skill-stats.js";
import { llmUsage } from "../llm-usage.js";
import { persistInbound } from "../messaging/inbox.js";
import { verifyWhatsAppSignature } from "../whatsapp/client.js";
import { verifyTeamsJwt } from "../teams/client.js";
import { verifyLineSignature } from "../line-official/client.js";
import { mimeForName, resolveMediaFile, verifyMediaSignature } from "../media-url.js";
import { encryptSettings, decryptSettings, isEncryptedEnvelope } from "../settings-crypto.js";
import {
  reserveIdempotency,
  releaseIdempotency,
  requireSessionOrApi,
  verifyWebhookAuth,
  webhookAuthEnabled,
  webhookAuthLevel,
  webhookAuthNotice,
  type RawBodyRequest,
} from "../middleware/hmac.js";
import { getMessages, reloadMessages, searchMessages, purgeMessages } from "../messages.js";
import { readDeadLetters, purgeDeadLetters } from "../deadletter.js";
import { runCheckup } from "../checkup.js";
import { redactText } from "../redact.js";
import { readAuditEntries, purgeAudit } from "../audit.js";
import { probePlatform } from "../monitor/platform-probe.js";
import { getDigest } from "../monitor/digest.js";
import { uploadHasRoom, uploadUsage } from "../uploads.js";
import { clientIp, ipGuard, isPrivateRequest } from "../middleware/ip.js";
import { loginRateLimit, rateLimit, recordLoginFailure, clearLoginFailures } from "../middleware/rateLimit.js";
import {
  changePassword,
  createSession,
  destroySession,
  hasSession,
  refreshSession,
  requireSameOrigin,
  requireSession,
  sessionRemainingMs,
  verifyCredentialsAsync,
} from "../middleware/session.js";
import { parseCron } from "../line/cron.js";
import { parseDateTimeInTz, nowInTz } from "../time.js";
import { renderDashboardHtml } from "./pages/dashboard.js";
import { renderSettingsHtml } from "./pages/settings.js";
import { renderConsoleHtml } from "./pages/console.js";
import { renderSkillsHtml } from "./pages/skills.js";
import { renderHooksHtml } from "./pages/hooks.js";
import { renderLoginHtml } from "./pages/login.js";
import { renderReadmeHtml, sanitizeReadmeHtml as sanitizeReadmeHtmlImpl } from "./pages/readme.js";
import { renderMessagesHtml } from "./pages/messages.js";

/** 測試沿用：sanitizeReadmeHtml 原匯出自 server.ts，現轉匯出自 pages/readme。 */
export { sanitizeReadmeHtmlImpl as sanitizeReadmeHtml };

function statusAccess(req: Request, res: Response, next: NextFunction): void {
  if (config.adminPrivateOnly) {
    if (!isPrivateRequest(req)) {
      logger.warn("非私人 IP 存取管理頁面被拒", { ip: clientIp(req) });
      res.status(403).send("Forbidden");
      return;
    }
  }
  next();
}
function sendError(res: Response, error: unknown): void {
  if (error instanceof TargetNotFoundError) {
    res.status(404).json({ ok: false, error: error.message });
    return;
  }
  if (error instanceof NotLoggedInError) {
    res.status(503).json({ ok: false, error: error.message });
    return;
  }
  const message = error instanceof Error ? error.message : String(error);
  res.status(500).json({ ok: false, error: message });
}
const MAX_SCHEDULE_AHEAD_MS = 30 * 24 * 60 * 60 * 1000;
const LANG_COOKIE = "lw_lang";
const LANG_COOKIE_MAX_AGE = 365 * 24 * 60 * 60;

/** 讀取瀏覽器的語言偏好 cookie（僅登入頁使用，不寫入設定檔）；無效回 undefined。 */
function readLangCookie(req: Request): Lang | undefined {
  const header = req.headers.cookie;
  if (!header) return undefined;
  for (const part of header.split(";")) {
    const index = part.indexOf("=");
    if (index < 0) continue;
    if (part.slice(0, index).trim() !== LANG_COOKIE) continue;
    let raw = part.slice(index + 1).trim();
    try {
      raw = decodeURIComponent(raw);
    } catch {
      return undefined;
    }
    if (isLang(raw)) return raw;
    return undefined;
  }
  return undefined;
}
function asRecord(value: unknown): Record<string, unknown> | undefined {
  return value && typeof value === "object" && !Array.isArray(value) ? (value as Record<string, unknown>) : undefined;
}
function parseTargets(value: unknown): string[] {
  const targets: string[] = [];
  if (typeof value === "string") {
    if (value.trim()) targets.push(value.trim());
  } else if (Array.isArray(value)) {
    for (const item of value) {
      if (typeof item === "string" && item.trim()) targets.push(item.trim());
    }
  }
  return targets;
}
function parseSticker(value: unknown): StickerInput | undefined {
  const raw = asRecord(value);
  if (!raw) return undefined;
  const packageId = raw.packageId ?? raw.package_id;
  const stickerId = raw.stickerId ?? raw.sticker_id;
  if (packageId === undefined || stickerId === undefined) return undefined;
  return {
    packageId: String(packageId),
    stickerId: String(stickerId),
    version: raw.version === undefined ? undefined : String(raw.version),
  };
}
function parseLocation(value: unknown): LocationInput | undefined {
  const raw = asRecord(value);
  if (!raw) return undefined;
  const latitude = Number(raw.latitude);
  const longitude = Number(raw.longitude);
  if (!Number.isFinite(latitude) || !Number.isFinite(longitude)) return undefined;
  return {
    title: typeof raw.title === "string" ? raw.title : "",
    address: typeof raw.address === "string" ? raw.address : "",
    latitude,
    longitude,
  };
}
function parseFlex(value: unknown): FlexInput | undefined {
  const raw = asRecord(value);
  if (!raw) return undefined;
  let contents: unknown = raw.contents ?? raw.json;
  if (typeof contents === "string") {
    try {
      contents = JSON.parse(contents);
    } catch {
      return undefined;
    }
  }
  const record = asRecord(contents);
  if (!record) return undefined;
  return {
    altText: typeof raw.altText === "string" && raw.altText ? raw.altText : "Flex 訊息",
    contents: record,
  };
}
function renderTemplate(text: string, vars: Record<string, string>): string {
  return text.replace(/\{\{\s*([\w.-]+)\s*\}\}/g, (match, key: string) =>
    Object.prototype.hasOwnProperty.call(vars, key) ? vars[key] : match,
  );
}
function parseVars(value: unknown): Record<string, string> {
  const raw = asRecord(value);
  if (!raw) return {};
  const vars: Record<string, string> = {};
  for (const [key, item] of Object.entries(raw)) {
    if (item === undefined || item === null) continue;
    vars[key] = typeof item === "string" ? item : String(item);
  }
  return vars;
}
function resolveRunAt(body: Record<string, unknown>): { runAt?: number; error?: string } {
  const delaySec = body.delaySec;
  if (delaySec !== undefined && delaySec !== null && delaySec !== "") {
    const seconds = Number(delaySec);
    if (!Number.isFinite(seconds) || seconds < 0) {
      return { error: "delaySec 必須是非負數（秒）" };
    }
    return { runAt: Date.now() + seconds * 1000 };
  }
  const sendAt = body.sendAt;
  if (sendAt === undefined || sendAt === null || sendAt === "") return {};
  let runAt: number;
  if (typeof sendAt === "number") {
    runAt = sendAt < 1e12 ? sendAt * 1000 : sendAt;
  } else if (typeof sendAt === "string") {
    const trimmed = sendAt.trim();
    const numeric = Number(trimmed);
    if (trimmed !== "" && Number.isFinite(numeric)) {
      runAt = numeric < 1e12 ? numeric * 1000 : numeric;
    } else {
      // 「YYYY-MM-DD HH:mm」以設定時區解讀，避免伺服器時區不同造成漂移。
      const tzParsed = /^\d{4}-\d{2}-\d{2} \d{2}:\d{2}(:\d{2})?$/.test(trimmed)
        ? parseDateTimeInTz(trimmed, config.timezone)
        : null;
      if (tzParsed !== null) {
        runAt = tzParsed;
      } else {
        const normalized = /^\d{4}-\d{2}-\d{2} \d{2}:\d{2}(:\d{2})?$/.test(trimmed)
          ? trimmed.replace(" ", "T")
          : trimmed;
        runAt = Date.parse(normalized);
      }
    }
  } else {
    return { error: "sendAt 格式錯誤" };
  }
  if (!Number.isFinite(runAt)) return { error: "sendAt 無法解析" };
  if (runAt < Date.now() - 60_000) return { error: "sendAt 不可早於現在" };
  if (runAt > Date.now() + MAX_SCHEDULE_AHEAD_MS) {
    return { error: "sendAt 最遠僅支援 30 天內" };
  }
  return { runAt };
}
/** 驗證 repeat cron；無效回錯誤訊息（呼叫端回 400），避免排程器丟出後變成 500。 */
function validateRepeat(value: unknown): { repeat: string } | { error: string } {
  const repeat = typeof value === "string" ? value.trim() : "";
  if (!repeat) return { repeat: "" };
  try {
    parseCron(repeat);
  } catch (error) {
    return { error: error instanceof Error ? error.message : "repeat 格式錯誤" };
  }
  return { repeat };
}
function findFlexTemplate(name: string): FlexInput | undefined {
  const tpl = config.flexTemplates.find((item) => item.name === name);
  if (!tpl) return undefined;
  try {
    const contents = asRecord(JSON.parse(tpl.contents));
    if (!contents) return undefined;
    return { altText: tpl.altText || "Flex 訊息", contents };
  } catch {
    return undefined;
  }
}
interface ParsedMessage {
  text?: string;
  file?: string;
  image?: string;
  video?: string;
  audio?: string;
  filename?: string;
  sticker?: StickerInput;
  location?: LocationInput;
  flex?: FlexInput;
}
function buildInputFromMessage(to: string, msg: ParsedMessage): SendInput {
  return {
    to,
    text: msg.text,
    file: msg.file,
    image: msg.image,
    video: msg.video,
    audio: msg.audio,
    filename: msg.filename,
    sticker: msg.sticker,
    location: msg.location,
    flex: msg.flex,
  };
}
function parseMessage(raw: unknown): ParsedMessage | { error: string } {
  const msg = asRecord(raw) ?? {};
  const vars = parseVars(msg.vars);
  let text = typeof msg.text === "string" ? msg.text : "";
  const templateName = typeof msg.template === "string" ? msg.template.trim() : "";
  if (templateName) {
    const template = config.templates.find((item) => item.name === templateName);
    if (!template) return { error: `找不到模板：${templateName}` };
    if (!text) text = template.text;
  }
  if (text && Object.keys(vars).length > 0) text = renderTemplate(text, vars);
  let flex = parseFlex(msg.flex);
  const flexName = typeof msg.flexTemplate === "string" ? msg.flexTemplate.trim() : "";
  if (!flex && flexName) {
    flex = findFlexTemplate(flexName);
    if (!flex) return { error: `找不到 Flex 樣板：${flexName}` };
    if (Object.keys(vars).length > 0) {
      flex = {
        altText: renderTemplate(flex.altText, vars),
        contents: JSON.parse(renderTemplate(JSON.stringify(flex.contents), vars)) as Record<string, unknown>,
      };
    }
  }
  const file = typeof msg.file === "string" ? msg.file.trim() : "";
  const image = typeof msg.image === "string" ? msg.image.trim() : "";
  const video = typeof msg.video === "string" ? msg.video.trim() : "";
  const audio = typeof msg.audio === "string" ? msg.audio.trim() : "";
  const sticker = parseSticker(msg.sticker);
  const location = parseLocation(msg.location);
  if (!text && !file && !image && !video && !audio && !sticker && !location && !flex) {
    return {
      error: "訊息需提供 text / file / image / video / audio / sticker / location / flex 至少一項",
    };
  }
  return {
    text,
    file,
    image,
    video,
    audio,
    filename: typeof msg.filename === "string" ? msg.filename.trim() : "",
    sticker,
    location,
    flex,
  };
}
function resolveInputs(body: Record<string, unknown>, targets: string[]): SendInput[] | { error: string } {
  const messagesRaw = body.messages;
  if (Array.isArray(messagesRaw) && messagesRaw.length > 0) {
    const perMessage: Array<{ to?: string; parsed: ParsedMessage }> = [];
    for (const raw of messagesRaw) {
      const result = parseMessage(raw);
      if ("error" in result) return result;
      const record = asRecord(raw);
      const to = record && typeof record.to === "string" ? record.to.trim() : "";
      perMessage.push({ to: to || undefined, parsed: result });
    }
    if (perMessage.every((item) => item.to)) {
      return perMessage.map((item) => buildInputFromMessage(item.to as string, item.parsed));
    }
    const inputs: SendInput[] = [];
    for (const to of targets) {
      for (const item of perMessage) {
        inputs.push(buildInputFromMessage(item.to ?? to, item.parsed));
      }
    }
    return inputs;
  }
  const result = parseMessage(body);
  if ("error" in result) return result;
  return targets.map((to) => buildInputFromMessage(to, result));
}
const ALL_PLATFORMS: Platform[] = ["line", "telegram", "whatsapp", "teams", "discord"];

/** 平台白名單判斷（route 輸入驗證用）。 */
function isPlatform(value: string): value is Platform {
  return (ALL_PLATFORMS as string[]).includes(value);
}
/** 某平台目前的登入 QR（若需人工掃描）。各服務自行提供 getQr()。 */
function platformQr(platform: string): string {
  const svc = getService(platform as Platform);
  return svc?.getQr?.() ?? "";
}
/** 各平台服務摘要（給 dashboard / status 用）。 */
function platformSummaries() {
  return listServices().map((service) => ({
    platform: service.platform,
    targets: service.listTargets().length,
    queue: service.getQueueStats(),
    qr: platformQr(service.platform) ? true : false,
    status: service.loginStatus?.() ?? getState().status,
  }));
}
/** 固定時間比較字串（避免以回應時間洩漏密鑰）。 */
function constantTimeEqual(a: string, b: string): boolean {
  return safeEqual(a, b);
}
/**
 * 產生 /webhook 系列的發送處理器，讓 LINE 與其他平台共用同一套請求解析/排程/轉發邏輯。
 * resolve 在請求時才解析服務，讓未啟用的平台回 503 而非啟動即失敗。
 */
function makeWebhookSender(resolveService: (req: Request) => IMessagingService | undefined) {
  return async (req: Request, res: Response): Promise<void> => {
    const service = resolveService(req);
    if (!service) {
      res.status(503).json({ ok: false, error: "平台服務未啟用" });
      return;
    }
    const body = asRecord(req.body) ?? {};
    const targets = parseTargets(body.to);
    const allowedExtraTo =
      Array.isArray(body.messages) &&
      body.messages.every((item: unknown) => {
        const record = asRecord(item);
        return record && typeof record.to === "string" && record.to.trim();
      });
    if (targets.length === 0 && !allowedExtraTo) {
      res.status(400).json({ ok: false, error: "to 必填（字串或字串陣列）" });
      return;
    }
    const resolved = resolveInputs(body, targets);
    if ("error" in resolved) {
      res.status(400).json({ ok: false, error: resolved.error });
      return;
    }
    const inputs = resolved;
    const { runAt, error: runAtError } = resolveRunAt(body);
    if (runAtError) {
      res.status(400).json({ ok: false, error: runAtError });
      return;
    }
    const repeatChecked = validateRepeat(body.repeat);
    if ("error" in repeatChecked) {
      res.status(400).json({ ok: false, error: repeatChecked.error });
      return;
    }
    const repeat = repeatChecked.repeat;
    const dedupKey =
      typeof req.header("x-idempotency-key") === "string" ? (req.header("x-idempotency-key") as string).trim() : "";
    if (dedupKey && !reserveIdempotency(dedupKey)) {
      logger.info("重複的 idempotency key，略過", { ip: req.ip, dedupKey });
      res.json({ ok: true, duplicate: true });
      return;
    }
    try {
      if (runAt !== undefined) {
        const job = service.schedule(inputs, runAt, repeat || undefined);
        logger.info("訊息已排程", {
          ip: req.ip,
          platform: service.platform,
          count: inputs.length,
          runAt: job.runAt,
          repeat: job.repeat,
        });
        res.json({
          ok: true,
          scheduled: true,
          id: job.id,
          runAt: job.runAt,
          repeat: job.repeat,
          count: inputs.length,
        });
        return;
      }
      await service.sendAdvanced(inputs);
      logger.info("訊息已轉發", { ip: req.ip, platform: service.platform, count: inputs.length });
      res.json({ ok: true, count: inputs.length });
    } catch (error) {
      // 佔位後失敗要釋放，合法重試才可再送。
      if (dedupKey) releaseIdempotency(dedupKey);
      logger.error("轉發失敗", {
        ip: req.ip,
        platform: service.platform,
        targets,
        error: error instanceof Error ? error.message : String(error),
      });
      sendError(res, error);
    }
  };
}
export function createServer(line: IMessagingService): express.Express {
  const app = express();
  // 依 request body 的 platform 解析服務；未指定或 "line" 一律用 LINE 服務。
  const serviceFor = (req: Request): IMessagingService => {
    const body = asRecord(req.body) ?? {};
    const platform = typeof body.platform === "string" ? body.platform.trim() : "";
    if (platform && platform !== "line") {
      const svc = getService(platform as Platform);
      if (!svc) throw new Error(`平台未啟用：${platform}`);
      return svc;
    }
    return line;
  };
  app.disable("x-powered-by");
  // 只信任本機迴路 proxy，避免直接對外暴露時被偽造 X-Forwarded-For 繞過 IP 限制。
  app.set("trust proxy", "loopback");
  // D2：靜態資源（CSS/JS 由 public/ 提供，與 README.md、icons/ 同為 cwd 相對路徑）。
  app.use("/static", express.static(resolve("./public"), { maxAge: "1h", index: false }));
  // 技能庫：library/ 內的技能 zip 與 index.html 目錄頁公開下載（無機敏內容；安裝一律走 /skills/install）。
  app.use("/library", express.static(resolve("./library"), { maxAge: "1h" }));
  app.use((_req, res, next) => {
    res.setHeader("X-Content-Type-Options", "nosniff");
    res.setHeader("Referrer-Policy", "no-referrer");
    res.setHeader("X-Frame-Options", "DENY");
    res.setHeader("Permissions-Policy", "camera=(), microphone=(), geolocation=()");
    next();
  });
  // C3：請求關聯 ID + access log（回傳 X-Request-Id 供追查）。
  // 同時記錄 C4 指標：請求數與耗時。
  app.use((req, res, next) => {
    const reqId = `${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 8)}`;
    (req as { reqId?: string }).reqId = reqId;
    res.setHeader("X-Request-Id", reqId);
    const start = Date.now();
    res.on("finish", () => {
      logger.debug("HTTP", {
        reqId,
        method: req.method,
        path: req.path,
        status: res.statusCode,
        ms: Date.now() - start,
        ip: req.ip,
      });
      recordMetric("http_requests_total", 1, {
        method: req.method,
        route: req.route?.path ?? req.path,
        status: String(res.statusCode),
      });
      recordMetric("http_request_duration_ms_sum", Date.now() - start, {
        method: req.method,
        route: req.route?.path ?? req.path,
      });
    });
    next();
  });
  if (!webhookAuthEnabled()) {
    logger.warn("webhook 未啟用任何驗證（HMAC/Token/API Token），將接受所有來源呼叫");
  }
  app.use(
    express.json({
      limit: `${config.maxBodyMb}mb`,
      verify: (req, _res, buf) => {
        (req as RawBodyRequest).rawBody = buf;
      },
    }),
  );
  app.get("/", (_req, res) => res.redirect("/dashboard"));
  // C4：Prometheus 文字格式指標（需 read 權限）。
  app.get("/metrics", statusAccess, requireSessionOrApi("read"), (_req, res) => {
    const lines: string[] = [renderMetrics().trimEnd()];
    for (const svc of listServices()) {
      const q = svc.getQueueStats();
      lines.push(`im_queue_depth{platform="${svc.platform}"} ${q.pending}`);
      const jobs = svc.listScheduled();
      const failed = jobs.filter((j) => j.lastError).length;
      lines.push(`scheduler_jobs{platform="${svc.platform}",state="scheduled"} ${jobs.length}`);
      lines.push(`scheduler_jobs{platform="${svc.platform}",state="failed"} ${failed}`);
    }
    res.set("Cache-Control", "no-store");
    res.type("text/plain; version=0.0.4").send(lines.join("\n") + "\n");
  });
  // K5：LLM 用量與費用估算（由 metrics counter 聚合，需 read 權限）。
  app.get("/llm/usage.json", statusAccess, requireSessionOrApi("read"), (_req, res) => {
    res.set("Cache-Control", "no-store");
    res.json(llmUsage());
  });
  // C1／J2：liveness——只要行程活著就 200，不呼叫任何平台（供 Docker HEALTHCHECK 與
  // 負載平衡器使用；平台掛掉時不該被重啟，那是 /health 的責任）。
  app.get("/healthz", (_req, res) => {
    res.set("Cache-Control", "no-store");
    res.json({ status: "ok", uptimeSec: Math.round(process.uptime()) });
  });
  // C1：各在線平台的健康狀態；任一異常即 503（供負載平衡／監控判斷）。
  app.get("/health", async (_req, res) => {
    const services = listServices();
    const detail: Record<string, boolean> = {};
    let allOk = services.length > 0;
    await Promise.all(
      services.map(async (svc) => {
        try {
          detail[svc.platform] = await svc.healthCheck();
        } catch {
          detail[svc.platform] = false;
        }
        if (!detail[svc.platform]) allOk = false;
      }),
    );
    res.status(allOk ? 200 : 503).json({ status: allOk ? "ok" : "bad", services: detail });
  });
  // P1-1 設定健檢：部署是否正確的一頁清單（現況＋怎麼修）；給人看的，機器探針用 /health。
  app.get("/health/check.json", statusAccess, requireSessionOrApi("read"), async (_req, res) => {
    res.set("Cache-Control", "no-store");
    res.json(await runCheckup());
  });
  // P2 網域報告：每支技能實際連過哪些網域 vs 宣告了哪些（切強制白名單前的依據）。
  app.get("/skills/domains.json", statusAccess, requireSessionOrApi("read"), (_req, res) => {
    res.set("Cache-Control", "no-store");
    const used = getSkillDomains();
    const declared: Record<string, string[]> = {};
    for (const s of listInstalled()) {
      const p = s.permissions?.network;
      if (p && p.length > 0) declared[s.id] = p;
    }
    const rows = Object.keys({ ...used, ...declared })
      .map((id) => {
        const actual = used[id] ?? [];
        const decl = declared[id] ?? [];
        const undeclared = actual.filter((d) => !decl.includes(d) && d !== "core");
        return {
          id,
          declared: decl,
          actual,
          undeclared,
          ok: undeclared.length === 0,
        };
      })
      .sort((a, b) => b.actual.length - a.actual.length);
    res.json({
      skills: rows,
      hosts: getOutboundStats().map((s) => ({ ...s, skills: getOutboundSkills(s.host) })),
      enforce: config.outboundEnforce,
    });
  });
  // P2 追蹤：最近 N 則收訊的完整鏈路（收到 → 技能 → 轉發 → 失敗）。
  app.get("/traces.json", statusAccess, requireSessionOrApi("read"), (req, res) => {
    res.set("Cache-Control", "no-store");
    const limit = Number(req.query.limit ?? 50);
    res.json({ traces: readTraces(Number.isFinite(limit) ? limit : 50) });
  });
  app.get("/dashboard", statusAccess, requireSessionOrApi("admin"), (_req, res) => {
    res.type("html").send(renderDashboardHtml());
  });
  app.get("/dashboard.json", statusAccess, requireSessionOrApi("read"), (req, res) => {
    res.set("Cache-Control", "no-store");
    const platform = typeof req.query.platform === "string" ? req.query.platform : "";
    const service = platform && platform !== "line" ? getService(platform as Platform) : line;
    const svc = service ?? line;
    // 每個在線平台各自的發送統計（分開呈現）。
    const statsByPlatform: Record<string, ReturnType<typeof getStats>> = {};
    for (const p of listServices()) {
      statsByPlatform[p.platform] = getStats(config.statsDays, p.platform);
    }
    res.json({
      state: getState(),
      // 安全燈號：red＝無驗證、yellow＝僅 URL token、green＝HMAC/API token。
      webhookAuth: webhookAuthLevel(),
      webhookStrict: config.hmacRequireNonce,
      webhookAuthNotice: webhookAuthNotice(),
      logs: logger.getRecent(),
      targets: svc.listTargets(),
      queue: svc.getQueueStats(),
      scheduled: svc.listScheduled(),
      platforms: platformSummaries(),
      knownPlatforms: ALL_PLATFORMS,
      stats: getStats(config.statsDays, svc.platform),
      statsByPlatform,
      messages: getMessages().slice(-50),
      // J8：實際生效的檔案路徑（容器與主機可能不同，改設定卻沒生效時先看這裡）。
      paths: {
        settings: resolve(config.settingsPath),
        storage: resolve(config.line.storagePath),
        messages: resolve(config.messagesPath),
        schedules: resolve(config.schedulesPath),
        stats: resolve(config.statsPath),
        logFile: resolve(config.logFile),
      },
    });
  });
  app.get("/status.json", statusAccess, requireSessionOrApi("read"), (req, res) => {
    res.set("Cache-Control", "no-store");
    const platform = typeof req.query.platform === "string" ? req.query.platform : "";
    const isNonLine = Boolean(platform) && platform !== "line";
    const svc = isNonLine ? getService(platform as Platform) : line;
    const disabled = isNonLine && !svc;
    res.json({
      state: getState(),
      logs: logger.getRecent(),
      targets: disabled ? [] : (svc ?? line).listTargets(),
      queue: disabled ? { pending: 0, running: false } : (svc ?? line).getQueueStats(),
      scheduled: disabled ? [] : (svc ?? line).listScheduled(),
      platforms: platformSummaries(),
      knownPlatforms: ALL_PLATFORMS,
      disabled: disabled,
    });
  });
  app.get("/tokens/usage.json", statusAccess, requireSessionOrApi("admin"), (_req, res) => {
    res.set("Cache-Control", "no-store");
    res.json({ usage: getTokenUsage() });
  });
  app.get("/status/qr", statusAccess, requireSession, async (req, res) => {
    const platform = typeof req.query.platform === "string" ? req.query.platform : "";
    // WhatsApp（Web 模式）：QR 由 Baileys 產生，存於服務內。
    let qrUrl = getState().qrUrl;
    if (platform === "whatsapp") {
      const wa = getService("whatsapp") as { getQr?: () => string } | undefined;
      qrUrl = wa?.getQr?.() || "";
    }
    if (!qrUrl) {
      res.status(404).send("no qr");
      return;
    }
    try {
      const buffer = await QRCode.toBuffer(qrUrl, { width: 360, margin: 1 });
      res.set("Cache-Control", "no-store");
      res.type("png").send(buffer);
    } catch {
      res.status(500).send("qr error");
    }
  });
  app.get("/login", statusAccess, (req, res) => {
    if (hasSession(req)) {
      res.redirect("/dashboard");
      return;
    }
    res.type("html");
    res.set("Cache-Control", "no-store");
    res.send(renderLoginHtml(readLangCookie(req) ?? config.language));
  });
  // 登入頁的語言偏好只存瀏覽器 cookie，不寫入設定檔（未登入不可寫設定）。
  app.post("/login/language", statusAccess, (req, res) => {
    const body = asRecord(req.body) ?? {};
    if (!isLang(body.lang)) {
      res.status(400).json({ ok: false, error: "unsupported language" });
      return;
    }
    res.setHeader("Set-Cookie", `${LANG_COOKIE}=${body.lang}; Path=/; Max-Age=${LANG_COOKIE_MAX_AGE}; SameSite=Lax`);
    res.json({ ok: true, language: body.lang });
  });
  app.post("/login", statusAccess, loginRateLimit, async (req, res) => {
    const body = req.body;
    const user = typeof body?.user === "string" ? body.user : "";
    const pass = typeof body?.pass === "string" ? body.pass : "";
    if (!(await verifyCredentialsAsync(user, pass))) {
      const locked = recordLoginFailure(user);
      logger.warn("登入失敗", { ip: req.ip, locked });
      audit(req, "login.fail", `${user || "(空)"}${locked ? "（已鎖定）" : ""}`);
      res
        .status(locked ? 429 : 401)
        .json({ ok: false, error: locked ? "此帳號嘗試過於頻繁，請稍後再試" : "帳號或密碼錯誤" });
      return;
    }
    clearLoginFailures(user);
    createSession(req, res);
    logger.info("登入成功", { ip: req.ip });
    audit(req, "login.success", user || "(空)");
    res.json({ ok: true });
  });
  // 舊路徑已移除：/settings/login、/settings/logout
  app.post("/logout", requireSameOrigin, (req, res) => {
    destroySession(req, res);
    res.json({ ok: true });
  });
  // 檢查 session 是否有效（不續期，供前端偵測逾時與同步倒數）
  app.get("/settings/session", statusAccess, (req, res) => {
    const remainingMs = sessionRemainingMs(req, false);
    if (remainingMs !== null) {
      res.json({ ok: true, remainingMs });
      return;
    }
    res.status(401).json({ ok: false, error: "需要登入" });
  });
  // 使用者有操作時續期（含重發 cookie，否則瀏覽器會在登入滿 5 分鐘後丟掉 cookie）
  app.post("/settings/touch", statusAccess, requireSameOrigin, (req, res) => {
    const remainingMs = refreshSession(req, res);
    if (remainingMs !== null) {
      res.json({ ok: true, remainingMs });
      return;
    }
    res.status(401).json({ ok: false, error: "需要登入" });
  });
  app.get("/console", statusAccess, requireSessionOrApi("admin"), (_req, res) => {
    res.type("html").send(renderConsoleHtml());
  });
  // P1 統一排程中心：跨平台所有排程（含技能任務）一覽＋靜音/勿擾控制。
  // 取消/改頻率沿用既有 /settings/scheduled/*（body 帶 platform）。
  const describeCronShort = (cron: string | undefined): string => {
    if (!cron) return "單次";
    const p = cron.trim().split(/\s+/);
    if (p.length !== 5) return cron;
    const [mi, h] = p;
    if (/^\*\/\d+$/.test(mi) && h === "*") return `每 ${mi.slice(2)} 分鐘`;
    if (mi === "*" && h === "*") return "每分鐘";
    if (/^\d+$/.test(mi) && /^\d+$/.test(h) && p[2] === "*" && p[3] === "*" && p[4] === "*") {
      return `每天 ${h.padStart(2, "0")}:${mi.padStart(2, "0")}`;
    }
    return cron;
  };
  // 排程中心已併入「技能」頁第 4 頁籤；舊書籤轉址過去（hash 由頁籤 JS 接手）。
  app.get("/schedules", statusAccess, requireSessionOrApi("admin"), (_req, res) => {
    res.redirect("/skills#schedules");
  });
  app.get("/schedules.json", statusAccess, requireSessionOrApi("read"), (_req, res) => {
    res.set("Cache-Control", "no-store");
    const alive = new Set<string>();
    const jobs: Array<Record<string, unknown>> = [];
    for (const svc of listServices()) {
      for (const j of svc.listScheduled()) {
        alive.add(j.id);
        const st = j.skillTask;
        jobs.push({
          platform: svc.platform,
          id: j.id,
          runAt: j.runAt,
          repeat: j.repeat ?? null,
          recurring: j.recurring,
          summary: j.summary,
          freq: describeCronShort(j.repeat),
          lastError: j.lastError ?? null,
          skillTask: st
            ? {
                skillId: st.skillId,
                task: st.task,
                chat: st.chat,
                args: st.args,
                skillName: getSkill(st.skillId)?.name ?? st.skillId,
              }
            : null,
        });
      }
    }
    const meta = pruneSchedulesMeta(alive);
    jobs.sort((a, b) => String(a.runAt).localeCompare(String(b.runAt)));
    // 勿擾「現在是否生效」由 server 算（跟 dispatch 延後判定同一套函式，單一真相）。
    const qw = meta.quiet.enabled ? parseQuietWindow(meta.quiet.from, meta.quiet.to) : null;
    const now = nowInTz();
    const quietActive = qw ? isQuietMinutes(now.getHours() * 60 + now.getMinutes(), qw) : false;
    res.json({
      jobs: jobs.map((j) => ({
        ...j,
        muted: meta.muted[String(j.id)] === true,
        lastRun: (meta.lastRuns[String(j.id)] ?? null) as { at: number; ok: boolean; error?: string } | null,
      })),
      quiet: meta.quiet,
      quietActive,
      globalMute: meta.globalMute,
    });
  });
  app.post("/schedules/mute", statusAccess, requireSessionOrApi("admin"), requireSameOrigin, (req, res) => {
    const body = asRecord(req.body) ?? {};
    const id = typeof body.id === "string" ? body.id : "";
    if (!id) {
      res.status(400).json({ ok: false, error: "id 必填" });
      return;
    }
    const meta = setJobMuted(id, body.muted !== false);
    audit(req, "schedules.mute", `${id}:${body.muted !== false ? "muted" : "unmuted"}`);
    res.json({ ok: true, muted: meta.muted[id] === true });
  });
  app.post("/schedules/quiet", statusAccess, requireSessionOrApi("admin"), requireSameOrigin, (req, res) => {
    const body = asRecord(req.body) ?? {};
    const enabled = body.enabled === true;
    const from = typeof body.from === "string" ? body.from : "23:00";
    const to = typeof body.to === "string" ? body.to : "07:00";
    if (enabled && !parseQuietWindow(from, to)) {
      res.status(400).json({ ok: false, error: "時段無效（HH:mm，且起訖不可相同）" });
      return;
    }
    const meta = setQuietHours({ enabled, from, to });
    audit(req, "schedules.quiet", enabled ? `${from}-${to}` : "off");
    res.json({ ok: true, quiet: meta.quiet });
  });
  app.post("/schedules/mute-all", statusAccess, requireSessionOrApi("admin"), requireSameOrigin, (req, res) => {
    const body = asRecord(req.body) ?? {};
    const meta = setGlobalMute(body.muted !== false);
    audit(req, "schedules.mute-all", body.muted !== false ? "on" : "off");
    res.json({ ok: true, globalMute: meta.globalMute });
  });
  app.get("/skills", statusAccess, requireSessionOrApi("admin"), (_req, res) => {
    res.type("html").send(renderSkillsHtml());
  });
  // 外部推播入口（hook 管理頁；獨立頂層頁）。
  app.get("/hooks", statusAccess, requireSessionOrApi("admin"), (_req, res) => {
    res.type("html").send(renderHooksHtml());
  });
  // 技能健康探測：單技能 5 秒逾時，全體結果快取 60 秒（A7）。
  let skillsHealthCache: {
    at: number;
    health: Record<string, Array<{ name: string; ok: boolean; detail?: string }>>;
  } | null = null;
  app.get("/skills/health", statusAccess, requireSessionOrApi("read"), async (_req, res) => {
    // P2 統一健康模型：探測（快取 60s）＋被動執行日誌（每次新鮮）＋近期技能死信。
    const journals = getSkillJournals();
    const journal: Record<
      string,
      { lastAt: number | null; lastOk: boolean | null; lastError?: string; consecFails: number; lastSuccessAt: number | null }
    > = {};
    for (const [id, j] of Object.entries(journals)) {
      journal[id] = {
        lastAt: j.lastAt,
        lastOk: j.lastOk,
        ...(j.lastError ? { lastError: j.lastError } : {}),
        consecFails: j.consecFails,
        lastSuccessAt: j.lastSuccessAt,
      };
    }
    const recentErrors = readDeadLetters(100)
      .filter((d) => d.kind.startsWith("skill:"))
      .slice(0, 10)
      .map((d) => ({ skill: d.kind.slice("skill:".length), time: d.time, summary: d.summary, error: d.error }));
    if (skillsHealthCache && Date.now() - skillsHealthCache.at < 60_000) {
      res.json({ health: skillsHealthCache.health, journal, recentErrors, cached: true });
      return;
    }
    const result: Record<string, Array<{ name: string; ok: boolean; detail?: string }>> = {};
    const withTimeout = async <T>(name: string, task: Promise<T>): Promise<T> => {
      let timer: NodeJS.Timeout | undefined;
      try {
        return await Promise.race([
          task,
          new Promise<never>((_, reject) => {
            timer = setTimeout(() => reject(new Error(`${name} 健康檢查逾時（5s）`)), 5000);
          }),
        ]);
      } finally {
        if (timer) clearTimeout(timer);
      }
    };
    await Promise.all(
      listSkills().map(async (skill) => {
        if (!skill.health) return;
        try {
          result[skill.id] = await withTimeout(skill.id, skill.health());
        } catch (error) {
          result[skill.id] = [{ name: "health", ok: false, detail: String(error) }];
        }
      }),
    );
    skillsHealthCache = { at: Date.now(), health: result };
    res.json({ health: result, journal, recentErrors, cached: false });
  });
  // P2 使用分析：近 7 日呼叫／失敗率／最後使用（被動日誌，不觸發探測）。
  app.get("/skills/usage.json", statusAccess, requireSessionOrApi("read"), (_req, res) => {
    res.json({ skills: getSkillUsage() });
  });
  // 觸發詞衝突比照：有效觸發詞（主詞可關、別名可改字/停用/自訂）算出的衝突，
  // 每列附各擁有者的出處（主觸發詞/別名＋實際用的字）與仲裁預測勝出者，供技能頁除錯面板用。
  app.get("/skills/conflicts.json", statusAccess, requireSessionOrApi("read"), (_req, res) => {
    const input = listSkills()
      .filter((def) => def.triggerMode !== "any")
      .map((def) => {
        const entry = config.skills.find((s) => s.id === def.id);
        const triggers = effectiveTriggers(entry ?? {}, def);
        return {
          id: def.id,
          enabled: entry?.enabled ?? false,
          words: triggers.map((t) => t.text),
          primaries: triggers.map((t) => t.primary),
        };
      });
    const conflicts = findTriggerConflicts(input).map((c) => {
      const owners = c.owners.map((id) => {
        const def = getSkill(id);
        const entry = config.skills.find((s) => s.id === id);
        const claims = def && entry ? effectiveTriggers(entry, def).map((t) => t.text) : [];
        // 該擁有者在這次衝突裡實際用的字：exact 就是衝突詞；prefix 取擁有者字裡與衝突詞互為前綴的最長者。
        const claim =
          c.kind === "exact"
            ? c.word
            : claims
                .filter((w) => w === c.word || c.word.startsWith(w) || w.startsWith(c.word))
                .sort((a, b) => b.length - a.length)[0] ?? c.word;
        return {
          id,
          name: def?.name ?? id,
          primary: c.ownerPrimary[id] !== false,
          claim,
        };
      });
      return { word: c.word, kind: c.kind, owners, winner: predictConflictWinner(c) };
    });
    res.json({ conflicts });
  });
  // P2 技能試跑：沙盒執行 def.run，只收集輸出（reply/媒體/排程/watch 全部攔截），不發送、不留狀態。
  app.post(
    "/skills/dry-run",
    statusAccess,
    requireSessionOrApi("admin"),
    requireSameOrigin,
    rateLimit,
    async (req, res) => {
      const body = asRecord(req.body) ?? {};
      const id = typeof body.id === "string" ? body.id.trim() : "";
      const text = typeof body.text === "string" ? body.text : "";
      if (!id) {
        res.status(400).json({ ok: false, error: "id 必填" });
        return;
      }
      const def = getSkill(id);
      if (!def) {
        res.status(404).json({ ok: false, error: "找不到技能" });
        return;
      }
      const entry = config.skills.find((s) => s.id === id);
      const replies: string[] = [];
      const media: Array<{ kind: string; filename?: string }> = [];
      const scheduled: string[] = [];
      const watched: string[] = [];
      const ctx: SkillContext = {
        text,
        args: text,
        fromName: "試跑",
        chat: "dry-run",
        fromMid: "",
        config: { ...(entry?.config ?? {}) },
        reply: async (t) => {
          replies.push(t);
        },
        sendImage: async (_source, filename) => {
          media.push({ kind: "image", ...(filename ? { filename } : {}) });
        },
        sendFile: async (_source, filename) => {
          media.push({ kind: "file", ...(filename ? { filename } : {}) });
        },
        schedule: (t, runAt) => {
          scheduled.push(`${new Date(runAt).toISOString()} ${t}`);
          return `dry-${scheduled.length}`;
        },
        watch: (opts) => {
          watched.push(opts.task);
          return `dry-${watched.length}`;
        },
        unwatch: () => false,
        watches: () => [],
        taskState: () => undefined,
      };
      audit(req, "skills.dryrun", `${id} ${text.slice(0, 50)}`);
      try {
        await Promise.race([
          def.run(ctx),
          new Promise<never>((_, reject) => {
            const timer = setTimeout(() => reject(new Error("試跑逾時（20s）")), 20000);
            if (typeof timer.unref === "function") timer.unref();
          }),
        ]);
        res.json({ ok: true, replies, media, scheduled, watched });
      } catch (error) {
        res.json({
          ok: false,
          error: redactText(error instanceof Error ? error.message : String(error)),
          replies,
          media,
          scheduled,
          watched,
        });
      }
    },
  );
  app.post(
    "/skills/llm/models",
    statusAccess,
    requireSessionOrApi("admin"),
    requireSameOrigin,
    rateLimit,
    async (req, res) => {
      const body = asRecord(req.body) ?? {};
      const raw: Record<string, string> = {};
      for (const [k, v] of Object.entries(body)) if (typeof v === "string") raw[k] = v;
      try {
        const cfg = llmConfigFrom(raw);
        const models = await listModels(cfg);
        res.json({ ok: true, models });
      } catch (error) {
        res.status(400).json({
          ok: false,
          error: error instanceof Error ? error.message : String(error),
        });
      }
    },
  );
  app.get("/skills/installed.json", statusAccess, requireSessionOrApi("read"), (_req, res) => {
    const installed = listInstalled();
    const externalIds = new Set(installed.map((s) => s.id));
    res.json({
      installed: installed.map((s) => ({ ...s, hasBackup: hasSkillBackup(s.id) })),
      builtin: listSkills()
        .filter((s) => isBuiltinSkill(s.id) && !externalIds.has(s.id))
        .map((s) => ({ id: s.id, name: s.name })),
      hidden: readHiddenSkills(),
    });
  });
  // P3 技能庫比對：已安裝版本 vs 庫 manifest，標示可更新（庫沒建過就回空，不炸）。
  app.get("/skills/updates.json", statusAccess, requireSessionOrApi("read"), (_req, res) => {
    const manifest = readLibraryIndex();
    const byId = new Map(manifest.map((m) => [m.id, m]));
    const updates = listInstalled()
      .filter((s) => byId.has(s.id))
      .map((s) => {
        const m = byId.get(s.id)!;
        return {
          id: s.id,
          name: s.name,
          installedVersion: s.version,
          latestVersion: m.version,
          canUpgrade: !!m.version && !!s.version && compareVersions(s.version, m.version) < 0,
          apiOk: m.api <= SKILL_API_VERSION,
        };
      });
    res.json({ updates, library: { built: manifest.length > 0, count: manifest.length } });
  });
  // P3 一鍵回滾：回到安裝前的版本（與備份交換，可反覆橫跳）。
  app.post("/skills/rollback", statusAccess, requireSessionOrApi("admin"), requireSameOrigin, async (req, res) => {
    const body = asRecord(req.body) ?? {};
    const id = typeof body.id === "string" ? body.id : "";
    if (!id) {
      res.status(400).json({ ok: false, error: "id 必填" });
      return;
    }
    const rolled = await rollbackSkill(id);
    if (!rolled) {
      res.status(404).json({ ok: false, error: "沒有可回滾的備份" });
      return;
    }
    audit(req, "skills.rollback", `${rolled.id} -> v${rolled.version || "?"}`);
    res.json({ ok: true, ...rolled });
  });
  // P3 直接升級：從技能庫 zip 安裝（沿用 installZip 的備份＋api 檢查）。
  app.post("/skills/upgrade", statusAccess, requireSessionOrApi("admin"), requireSameOrigin, async (req, res) => {
    const body = asRecord(req.body) ?? {};
    const id = typeof body.id === "string" ? body.id : "";
    if (!id) {
      res.status(400).json({ ok: false, error: "id 必填" });
      return;
    }
    const entry = readLibraryIndex().find((m) => m.id === safeName(id));
    if (!entry) {
      res.status(404).json({ ok: false, error: "技能庫沒有這個技能" });
      return;
    }
    if (entry.api > SKILL_API_VERSION) {
      res.status(400).json({
        ok: false,
        error: `技能庫版本需要更新的主機（api ${entry.api} > 本機 ${SKILL_API_VERSION}），請先更新 IM Webhook`,
      });
      return;
    }
    const zip = readLibraryZip(entry.id);
    if (!zip) {
      res.status(404).json({ ok: false, error: "技能庫缺少 zip 檔（請重建技能庫）" });
      return;
    }
    try {
      const result = await installZip(zip);
      audit(req, "skills.upgrade", `${result.id} v${result.previousVersion || "?"} -> v${result.version || "?"}`);
      res.json({ ok: true, ...result });
    } catch (error) {
      res.status(400).json({
        ok: false,
        error: error instanceof Error ? error.message : String(error),
      });
    }
  });
  app.post("/skills/restore", statusAccess, requireSessionOrApi("admin"), requireSameOrigin, async (req, res) => {
    const body = asRecord(req.body) ?? {};
    const id = typeof body.id === "string" ? body.id : "";
    if (!id) {
      res.status(400).json({ ok: false, error: "id 必填" });
      return;
    }
    const restored = restoreSkill(id);
    if (!restored) {
      res.status(404).json({ ok: false, error: "找不到已隱藏的技能" });
      return;
    }
    await reloadSkills();
    audit(req, "skills.restore", id);
    res.json({ ok: true });
  });
  app.post(
    "/skills/install",
    statusAccess,
    requireSessionOrApi("admin"),
    requireSameOrigin,
    express.raw({ type: "*/*", limit: `${config.maxBodyMb}mb` }),
    async (req, res) => {
      const data = Buffer.isBuffer(req.body) ? req.body : (req as RawBodyRequest).rawBody;
      if (!data || data.length === 0) {
        res.status(400).json({ ok: false, error: "沒有收到檔案內容" });
        return;
      }
      try {
        const result = await installZip(data);
        audit(
          req,
          "skills.install",
          `${result.id}${result.permissions ? `｜權限：${describePermissions(result.permissions)}` : "｜未宣告權限"}`,
        );
        res.json({ ok: true, ...result });
      } catch (error) {
        res.status(400).json({
          ok: false,
          error: error instanceof Error ? error.message : String(error),
        });
      }
    },
  );
  app.post("/skills/uninstall", statusAccess, requireSessionOrApi("admin"), requireSameOrigin, async (req, res) => {
    const body = asRecord(req.body) ?? {};
    const id = typeof body.id === "string" ? body.id : "";
    if (!id) {
      res.status(400).json({ ok: false, error: "id 必填" });
      return;
    }
    const removed = await uninstallSkill(id);
    if (!removed) {
      res.status(404).json({ ok: false, error: "找不到技能" });
      return;
    }
    audit(req, "skills.uninstall", id);
    res.json({ ok: true });
  });
  app.post("/skills", statusAccess, requireSessionOrApi("admin"), requireSameOrigin, (req, res) => {
    try {
      const body = asRecord(req.body) ?? {};
      const assistant = asRecord(body.assistant);
      const skills = Array.isArray(body.skills) ? body.skills : [];
      const current = currentSettings();
      // Safety: refuse to save empty skills list when existing config has skills
      if (skills.length === 0 && current.skills.length > 0) {
        res.status(400).json({
          ok: false,
          error: `拒絕儲存：技能清單為空，但現有設定有 ${current.skills.length} 個技能。請重新整理頁面後再試。`,
        });
        return;
      }
      const mappedSkills = skills.map((item: unknown) => {
        const s = asRecord(item) ?? {};
        const config = asRecord(s.config) ?? {};
        const configOut: Record<string, string> = {};
        for (const [k, v] of Object.entries(config)) configOut[k] = String(v ?? "");
        const rawAllowed = Array.isArray(s.allowedUsers) ? s.allowedUsers : [];
        // 別名設定：去空白、去重、上限（防手改請求灌爆）；停用別名即使不在內建清單也保留（無害，升級技能後仍有效）。
        const cleanWords = (v: unknown): string[] => {
          if (!Array.isArray(v)) return [];
          const out: string[] = [];
          for (const x of v) {
            const w = String(x ?? "").trim();
            if (!w || w.length > 24 || out.includes(w)) continue;
            out.push(w);
            if (out.length >= 30) break;
          }
          return out;
        };
        // 內建別名改字：{ 內建原文: 改後文字 }，兩邊都去空白、改後空字串＝取消改字（不存）。
        const cleanAliasText = (v: unknown): Record<string, string> => {
          const rec = asRecord(v) ?? {};
          const out: Record<string, string> = {};
          for (const [k, raw] of Object.entries(rec)) {
            const key = String(k ?? "").trim();
            const val = String(raw ?? "").trim();
            if (!key || !val || key.length > 24 || val.length > 24) continue;
            if (key === val) continue;
            out[key] = val;
            if (Object.keys(out).length >= 30) break;
          }
          return out;
        };
        // 自訂別名：字串（舊格式＝啟用）或 { text, enabled }；正規化成物件存檔。
        const cleanExtra = (v: unknown): Array<{ text: string; enabled: boolean }> => {
          if (!Array.isArray(v)) return [];
          const out: Array<{ text: string; enabled: boolean }> = [];
          const seen = new Set<string>();
          for (const x of v) {
            const rec = asRecord(x);
            const text = String(rec ? (rec.text ?? "") : (x ?? "")).trim();
            const enabled = rec ? rec.enabled !== false : true;
            if (!text || text.length > 24 || seen.has(text)) continue;
            seen.add(text);
            out.push({ text, enabled });
            if (out.length >= 30) break;
          }
          return out;
        };
        return {
          id: typeof s.id === "string" ? s.id : "",
          enabled: s.enabled === true,
          trigger: typeof s.trigger === "string" ? s.trigger : "",
          triggerEnabled: s.triggerEnabled !== false,
          allowedUsers: rawAllowed.map((u: unknown) => String(u ?? "").trim()).filter((u: string) => u.length > 0),
          disabledAliases: cleanWords(s.disabledAliases),
          aliasText: cleanAliasText(s.aliasText),
          extraAliases: cleanExtra(s.extraAliases),
          config: configOut,
        };
      });
      // F2：先驗證「啟用中」技能的欄位（指出技能與欄位），通過才存檔。
      const fieldErrors: string[] = [];
      for (const entry of mappedSkills) {
        if (!entry.enabled) continue;
        const def = getSkill(entry.id);
        if (!def) continue;
        fieldErrors.push(...validateSkillConfig(def, entry.config, config.language));
      }
      if (fieldErrors.length > 0) {
        res.status(400).json({ ok: false, error: fieldErrors.join("；") });
        return;
      }
      audit(
        req,
        "skills.save",
        mappedSkills
          .filter((s) => s.enabled)
          .map((s) => s.id)
          .join(","),
      );
      const saved = saveSettings({
        ...current,
        assistant: assistant
          ? {
              enabled: assistant.enabled === true,
              name: typeof assistant.name === "string" && assistant.name.trim() ? assistant.name.trim() : "阿寶",
            }
          : current.assistant,
        skills: mappedSkills,
      });
      res.json({ ok: true, assistant: saved.assistant, skills: saved.skills });
    } catch (error) {
      res.status(400).json({
        ok: false,
        error: error instanceof Error ? error.message : String(error),
      });
    }
  });
  app.post("/skills/global-llm", statusAccess, requireSessionOrApi("admin"), requireSameOrigin, (req, res) => {
    try {
      const body = asRecord(req.body) ?? {};
      const gl = asRecord(body.globalLlm) ?? {};
      const current = currentSettings();
      const saved = saveSettings({
        ...current,
        globalLlm: {
          provider: typeof gl.provider === "string" ? gl.provider : "openai",
          baseUrl: typeof gl.baseUrl === "string" ? gl.baseUrl : "",
          apiKey: typeof gl.apiKey === "string" ? gl.apiKey : "",
          model: typeof gl.model === "string" ? gl.model : "",
          systemPrompt: typeof gl.systemPrompt === "string" ? gl.systemPrompt : "",
          temperature: Number(gl.temperature) || 0.7,
          maxTokens: Math.max(1, Number(gl.maxTokens) || 2048),
          timeoutMs: Math.max(1000, Number(gl.timeoutMs) || 30000),
        },
      });
      audit(req, "skills.globalLlm", saved.globalLlm.provider);
      res.json({ ok: true, globalLlm: saved.globalLlm });
    } catch (error) {
      res.status(400).json({
        ok: false,
        error: error instanceof Error ? error.message : String(error),
      });
    }
  });
  app.get("/settings", statusAccess, requireSessionOrApi("admin"), (_req, res) => {
    res.type("html").send(renderSettingsHtml());
  });
  app.get("/readme", statusAccess, requireSessionOrApi("admin"), (_req, res) => {
    res.type("html").send(renderReadmeHtml());
  });
  app.get("/messages", statusAccess, requireSessionOrApi("admin"), (_req, res) => {
    res.type("html").send(renderMessagesHtml());
  });
  app.get("/messages.json", statusAccess, requireSessionOrApi("read"), (req, res) => {
    res.set("Cache-Control", "no-store");
    const q = req.query;
    const str = (v: unknown): string => (typeof v === "string" ? v : "");
    const limitRaw = str(q.limit).trim();
    const num = Number(limitRaw);
    res.json({
      messages: searchMessages({
        q: str(q.q),
        chat: str(q.chat),
        since: str(q.since),
        until: str(q.until),
        sinceTs: str(q.sinceTs),
        untilTs: str(q.untilTs),
        chatType: str(q.chatType),
        limit: limitRaw !== "" && Number.isFinite(num) ? num : undefined,
      }),
    });
  });
  // I1：清除訊息紀錄（記憶體＋檔案），需二次確認由前端處理。
  app.post("/messages/purge", statusAccess, requireSessionOrApi("admin"), requireSameOrigin, (req, res) => {
    const result = purgeMessages();
    audit(req, "messages.purge", `memory:${result.memory} file:${result.file}`);
    res.json({ ok: true, ...result });
  });
  // A3：死信列表（最近 100 筆，供檢視失敗原因）。
  app.get("/deadletter.json", statusAccess, requireSessionOrApi("read"), (req, res) => {
    res.set("Cache-Control", "no-store");
    const q = req.query;
    const limit = Number(typeof q.limit === "string" ? q.limit : "");
    res.json({ deadletters: readDeadLetters(Number.isFinite(limit) ? limit : 100) });
  });
  // K4：死信重送（payload 為失敗當下的 SendInput[]；技能類無 payload 不可重送）。
  app.post("/deadletter/retry", statusAccess, requireSessionOrApi("admin"), requireSameOrigin, async (req, res) => {
    const body = asRecord(req.body) ?? {};
    const platform = typeof body.platform === "string" ? body.platform.trim() : "";
    const kind = typeof body.kind === "string" ? body.kind : "";
    const payload = Array.isArray(body.payload) ? body.payload : [];
    if (!platform) {
      res.status(400).json({ ok: false, error: "platform 必填" });
      return;
    }
    if (kind !== "send" && kind !== "scheduled" && kind !== "scheduled-misfired") {
      res.status(400).json({ ok: false, error: "此死信無法自動重送（技能類需重查原訊息）" });
      return;
    }
    if (payload.length === 0) {
      res.status(400).json({ ok: false, error: "舊資料無 payload，無法重送（此筆僅供檢視）" });
      return;
    }
    const svc = platform === "line" ? line : getService(platform as Platform);
    if (!svc) {
      res.status(400).json({ ok: false, error: `平台未啟用：${platform}` });
      return;
    }
    try {
      await svc.sendAdvanced(payload as never);
      audit(req, "deadletter.retry", `${platform}:${kind}`);
      res.json({ ok: true });
    } catch (error) {
      sendError(res, error);
    }
  });
  // K4：清除全部死信。
  app.post("/deadletter/purge", statusAccess, requireSessionOrApi("admin"), requireSameOrigin, (req, res) => {
    const removed = purgeDeadLetters();
    audit(req, "deadletter.purge", `removed:${removed}`);
    res.json({ ok: true, removed });
  });
  // 稽核紀錄列表（登入成敗、設定變更、技能安裝/移除等）。
  app.get("/audit.json", statusAccess, requireSessionOrApi("read"), (req, res) => {
    res.set("Cache-Control", "no-store");
    const limit = Number(typeof req.query.limit === "string" ? req.query.limit : "");
    res.json({ audits: readAuditEntries(Number.isFinite(limit) ? limit : 100) });
  });
  // 清空稽核紀錄（管理員）。
  app.post("/audit/purge", statusAccess, requireSessionOrApi("admin"), requireSameOrigin, (req, res) => {
    const removed = purgeAudit();
    audit(req, "audit.purge", `removed:${removed}`);
    res.json({ ok: true, removed });
  });
  // 平台連線測試（設定頁「測試連線」）：用平台官方 API 驗 token／webhook 狀態。
  // 前端送目前表單值；缺的欄位以「已儲存設定」補，因此不必先儲存就能測。
  app.post("/platforms/test", statusAccess, requireSessionOrApi("admin"), requireSameOrigin, async (req, res) => {
    const body = asRecord(req.body) ?? {};
    const platform = typeof body.platform === "string" ? body.platform.trim() : "";
    if (!isPlatform(platform)) {
      res.status(400).json({ ok: false, error: `未知平台：${platform}` });
      return;
    }
    const values = (asRecord(body.values) ?? {}) as Record<string, unknown>;
    const str = (key: string): string => (typeof values[key] === "string" ? (values[key] as string) : "");
    const saved = currentSettings();
    const merged: Record<string, string> = {
      botToken: str("botToken") || saved.telegram.botToken || saved.discord.botToken,
      webhookUrl: str("webhookUrl") || saved.telegram.webhookUrl,
      channelAccessToken: str("channelAccessToken") || saved.line.official.channelAccessToken,
      accessToken: str("accessToken") || saved.whatsapp.accessToken,
      phoneNumberId: str("phoneNumberId") || saved.whatsapp.phoneNumberId,
      apiVersion: str("apiVersion") || saved.whatsapp.apiVersion,
      appId: str("appId") || saved.teams.appId,
      appPassword: str("appPassword") || saved.teams.appPassword,
      tenantId: str("tenantId") || saved.teams.tenantId,
    };
    // 個人帳號模式（LINE selfbot / WhatsApp web）沒有 API 可探測，回資訊性結果。
    if (platform === "line" && saved.line.mode === "personal") {
      audit(req, "platform.test", "line:personal");
      res.json({ ok: true, detail: "LINE 個人帳號（selfbot）無 API 可驗證，登入狀態請看 /dashboard。" });
      return;
    }
    if (platform === "whatsapp" && saved.whatsapp.mode === "web") {
      audit(req, "platform.test", "whatsapp:web");
      res.json({ ok: true, detail: "WhatsApp 個人帳號（Web）無 API 可驗證，登入狀態請看 /dashboard。" });
      return;
    }
    const result = await probePlatform(platform, merged);
    audit(req, "platform.test", `${platform}:${result.ok ? "ok" : "fail"}`);
    res.json({ ok: result.ok, detail: result.detail });
  });
  // 每日摘要立即寄送（設定頁「立即寄送」；不等排程）。
  app.post("/digest/test", statusAccess, requireSessionOrApi("admin"), requireSameOrigin, async (req, res) => {
    const result = await getDigest().sendNow();
    audit(req, "digest.send", result.ok ? "ok" : "fail");
    if (!result.ok) {
      res.status(502).json({ ok: false, detail: result.text });
      return;
    }
    res.json({ ok: true, text: result.text });
  });
    // 規則模擬器（唯讀）：以目前設定跑一遍收訊比對，不發送/不執行。
    // 延遲載入 simulate（它靜態引用技能實作）：沒有註冊 @lw hook 時只壞這條路由，不影響啟動。
    app.post("/console/simulate", statusAccess, requireSessionOrApi("read"), requireSameOrigin, async (req, res) => {
        const body = asRecord(req.body) ?? {};
        const text = typeof body.text === "string" ? body.text : "";
        if (!text.trim()) {
            res.status(400).json({ ok: false, error: "請輸入要模擬的訊息文字" });
            return;
        }
        try {
            const { simulateDispatch, renderSimulation } = await import("../messaging/simulate.js");
            const result = simulateDispatch({
                text,
                chat: typeof body.chat === "string" ? body.chat : "",
                fromId: typeof body.fromId === "string" ? body.fromId : "",
                fromName: typeof body.fromName === "string" ? body.fromName : "",
                chatName: typeof body.chatName === "string" ? body.chatName : "",
            });
            res.json({ ok: true, result: { ...result, rendered: renderSimulation(result) } });
        } catch (error) {
            res.status(500).json({
                ok: false,
                error: `模擬器載入失敗（技能模組無法解析，確認啟動時有 --import ./alias.mjs）：${error instanceof Error ? error.message : String(error)}`,
            });
        }
    });
  // J3：備份（設定＋登入狀態＋排程），沿用 AES-256-GCM 加密；還原前自動備份現況。
  app.get("/settings/backup", statusAccess, requireSessionOrApi("admin"), (req, res) => {
    const password = typeof req.query.password === "string" ? req.query.password : "";
    if (!password) {
      res.status(400).json({ ok: false, error: "備份需設定密碼（?password=）" });
      return;
    }
    try {
      const bundle = readBackupBundle();
      const envelope = encryptSettings(bundle, password);
      audit(req, "settings.backup");
      res.set("Cache-Control", "no-store");
      res.setHeader("Content-Disposition", `attachment; filename="im-webhook-backup-${Date.now()}.enc.json"`);
      res.type("application/json").send(JSON.stringify(envelope, null, 2));
    } catch (error) {
      res.status(500).json({ ok: false, error: error instanceof Error ? error.message : String(error) });
    }
  });
  app.post("/settings/backup/restore", statusAccess, requireSessionOrApi("admin"), requireSameOrigin, (req, res) => {
    try {
      const body = asRecord(req.body) ?? {};
      const envelope = body.bundle ?? body.settings ?? req.body;
      if (!isEncryptedEnvelope(envelope)) {
        res.status(400).json({ ok: false, error: "不是有效的加密備份檔" });
        return;
      }
      const password = typeof body.password === "string" ? body.password : "";
      if (!password) {
        res.status(400).json({ ok: false, error: "還原需輸入備份時的密碼" });
        return;
      }
      let bundle: unknown;
      try {
        bundle = decryptSettings(envelope, password);
      } catch {
        res.status(400).json({ ok: false, error: "密碼錯誤或檔案已損毀" });
        return;
      }
      // 還原前先自動備份現況（防誤操作）。
      const safety = readBackupBundle();
      const safetyPath = `${config.settingsPath}.restore-bak-${Date.now()}.json`;
      try {
        writeFileSync(safetyPath, JSON.stringify(safety, null, 2), { mode: 0o600 });
      } catch (error) {
        logger.warn("還原前備份現況失敗", { error: String(error) });
      }
      const restored = restoreBackupBundle(bundle);
      reloadMessages();
      audit(req, "settings.backup.restore", `safety:${safetyPath}`);
      res.json({ ok: true, restored, safetyBackup: safetyPath });
    } catch (error) {
      res.status(400).json({
        ok: false,
        error: error instanceof Error ? error.message : String(error),
      });
    }
  });
  app.get("/settings.json", statusAccess, requireSessionOrApi("admin"), (_req, res) => {
    res.set("Cache-Control", "no-store");
    res.json(currentSettings());
  });
  app.get("/settings/export", statusAccess, requireSessionOrApi("admin"), (req, res) => {
    const data = currentSettings();
    const password = typeof req.query.password === "string" ? req.query.password : "";
    res.set("Cache-Control", "no-store");
    audit(req, "settings.export", password ? "encrypted" : "plaintext");
    if (password) {
      // 密碼加密匯出：整個設定以 AES-256-GCM 加密。
      const envelope = encryptSettings(data, password);
      res.setHeader("Content-Disposition", `attachment; filename="im-webhook-settings-${Date.now()}.enc.json"`);
      res.type("application/json").send(JSON.stringify(envelope, null, 2));
      return;
    }
    res.setHeader("Content-Disposition", `attachment; filename="im-webhook-settings-${Date.now()}.json"`);
    res.type("application/json").send(JSON.stringify(data, null, 2));
  });
  app.post("/settings/import", statusAccess, requireSessionOrApi("admin"), requireSameOrigin, (req, res) => {
    try {
      const body = asRecord(req.body) ?? {};
      let incoming: unknown = body.settings ?? req.body;
      // 若為加密信封，需 body.password 才能解。
      if (isEncryptedEnvelope(incoming)) {
        const password = typeof body.password === "string" ? body.password : "";
        if (!password) {
          res.status(400).json({ ok: false, error: "此為加密設定檔，請輸入匯出時的密碼" });
          return;
        }
        try {
          incoming = decryptSettings(incoming, password);
        } catch {
          res.status(400).json({ ok: false, error: "密碼錯誤或檔案已損毀" });
          return;
        }
      }
      const saved = saveSettings(incoming);
      reloadMessages();
      logger.info("已匯入設定", { ip: req.ip });
      audit(req, "settings.import");
      res.json({ ok: true, settings: saved });
    } catch (error) {
      res.status(400).json({
        ok: false,
        error: error instanceof Error ? error.message : String(error),
      });
    }
  });
  app.post("/settings", statusAccess, requireSessionOrApi("admin"), requireSameOrigin, (req, res) => {
    try {
      // 設定頁只送出它管理的欄位；其餘（assistant / skills / language / statusPublic…）
      // 以現值補齊，避免被 schema 預設值覆蓋（例如助理名稱被重設回「阿寶」）。
      const body = asRecord(req.body) ?? {};
      const merged = { ...currentSettings(), ...body };
      const saved = saveSettings(merged);
      reloadMessages();
      audit(req, "settings.save");
      res.json({ ok: true, settings: saved });
    } catch (error) {
      res.status(400).json({
        ok: false,
        error: error instanceof Error ? error.message : String(error),
      });
    }
  });
  app.post("/settings/language", statusAccess, requireSessionOrApi("admin"), requireSameOrigin, (req, res) => {
    const body = asRecord(req.body) ?? {};
    if (!isLang(body.lang)) {
      res.status(400).json({ ok: false, error: "unsupported language" });
      return;
    }
    try {
      saveSettings({ ...currentSettings(), language: body.lang });
      res.json({ ok: true, language: body.lang });
    } catch (error) {
      res.status(500).json({ ok: false, error: String(error) });
    }
  });
  app.post("/settings/password", statusAccess, requireSessionOrApi("admin"), requireSameOrigin, (req, res) => {
    const body = asRecord(req.body) ?? {};
    const current = typeof body.current === "string" ? body.current : "";
    const next = typeof body.next === "string" ? body.next : "";
    const result = changePassword(current, next);
    if (!result.ok) {
      res.status(400).json({ ok: false, error: result.error ?? "變更失敗" });
      return;
    }
    audit(req, "settings.password");
    res.json({ ok: true });
  });
  app.post(
    "/settings/upload",
    statusAccess,
    requireSessionOrApi("admin"),
    requireSameOrigin,
    express.raw({ type: "*/*", limit: `${config.maxBodyMb}mb` }),
    (req, res) => {
      let name: string;
      try {
        name = decodeURIComponent(String(req.header("x-filename") ?? "upload")).trim() || "upload";
      } catch {
        res.status(400).json({ ok: false, error: "檔名編碼錯誤" });
        return;
      }
      const data = Buffer.isBuffer(req.body) ? req.body : (req as RawBodyRequest).rawBody;
      if (!data || data.length === 0) {
        res.status(400).json({ ok: false, error: "沒有收到檔案內容" });
        return;
      }
      // I2：總量配額，超過拒絕新的上傳。
      if (!uploadHasRoom(data.length)) {
        const usage = uploadUsage();
        logger.warn("上傳配額已滿，拒絕上傳", { bytes: data.length, usage });
        res.status(413).json({ ok: false, error: "上傳空間已滿，請先清理舊檔" });
        return;
      }
      try {
        mkdirSync(config.uploadsPath, { recursive: true });
        const safe = basename(name).replace(/[^\w.\-]+/g, "_") || "upload.bin";
        const stored = `${Date.now()}-${safe}`;
        const fullPath = resolve(config.uploadsPath, stored);
        writeFileSync(fullPath, data);
        logger.info("已上傳檔案", { file: stored, bytes: data.length });
        audit(req, "settings.upload", `${stored} (${data.length} bytes)`);
        // 只回傳上傳目錄內的相對檔名，不暴露伺服器絕對路徑。
        res.json({ ok: true, path: stored, filename: safe, bytes: data.length });
      } catch (error) {
        res.status(500).json({ ok: false, error: `儲存失敗：${String(error)}` });
      }
    },
  );
  app.post("/settings/relogin", statusAccess, requireSessionOrApi("admin"), requireSameOrigin, (_req, res) => {
    logger.info("手動觸發重新登入");
    void line.recover();
    res.json({ ok: true });
  });
  app.post("/settings/refresh", statusAccess, requireSessionOrApi("admin"), requireSameOrigin, async (_req, res) => {
    try {
      await line.refreshContacts();
      res.json({ ok: true });
    } catch (error) {
      sendError(res, error);
    }
  });
  app.post("/settings/test", statusAccess, requireSessionOrApi("admin"), requireSameOrigin, async (req, res) => {
    const body = asRecord(req.body) ?? {};
    const to = typeof body.to === "string" ? body.to.trim() : "";
    if (!to) {
      res.status(400).json({ ok: false, error: "to 必填" });
      return;
    }
    // 可指定平台（LINE / Telegram）；未指定則用 LINE，維持舊行為。
    const platform = typeof body.platform === "string" ? body.platform.trim() : "";
    const target = platform && platform !== "line" ? getService(platform as Platform) : line;
    if (!target) {
      res.status(400).json({ ok: false, error: `平台未啟用：${platform}` });
      return;
    }
    const parsed = resolveInputs({ ...body, to }, [to]);
    if ("error" in parsed) {
      res.status(400).json({ ok: false, error: parsed.error });
      return;
    }
    const { runAt, error: runAtError } = resolveRunAt(body);
    if (runAtError) {
      res.status(400).json({ ok: false, error: runAtError });
      return;
    }
    const repeatChecked = validateRepeat(body.repeat);
    if ("error" in repeatChecked) {
      res.status(400).json({ ok: false, error: repeatChecked.error });
      return;
    }
    const repeat = repeatChecked.repeat;
    try {
      if (runAt !== undefined) {
        const job = target.schedule(parsed, runAt, repeat || undefined);
        res.json({ ok: true, scheduled: true, id: job.id, runAt: job.runAt, repeat: job.repeat });
        return;
      }
      await target.sendAdvanced(parsed);
      res.json({ ok: true });
    } catch (error) {
      sendError(res, error);
    }
  });
  app.post("/settings/scheduled/cancel", statusAccess, requireSessionOrApi("admin"), requireSameOrigin, (req, res) => {
    const body = asRecord(req.body) ?? {};
    const id = typeof body.id === "string" ? body.id : "";
    let svc: IMessagingService;
    try {
      svc = serviceFor(req);
    } catch (error) {
      res.status(400).json({ ok: false, error: error instanceof Error ? error.message : String(error) });
      return;
    }
    if (!id || !svc.cancelScheduled(id)) {
      res.status(404).json({ ok: false, error: "找不到排程" });
      return;
    }
    audit(req, "scheduled.cancel", `${svc.platform}:${id}`);
    res.json({ ok: true, platform: svc.platform });
  });
  app.post("/settings/scheduled/update", statusAccess, requireSessionOrApi("admin"), requireSameOrigin, (req, res) => {
    const body = asRecord(req.body) ?? {};
    const id = typeof body.id === "string" ? body.id : "";
    if (!id) {
      res.status(400).json({ ok: false, error: "id 必填" });
      return;
    }
    const patch: { runAt?: number; repeat?: string | null } = {};
    if (body.delaySec !== undefined && body.delaySec !== null && body.delaySec !== "") {
      const seconds = Number(body.delaySec);
      if (!Number.isFinite(seconds) || seconds < 0) {
        res.status(400).json({ ok: false, error: "delaySec 必須是非負數（秒）" });
        return;
      }
      patch.runAt = Date.now() + seconds * 1000;
    } else if (body.sendAt !== undefined && body.sendAt !== null && body.sendAt !== "") {
      const resolved = resolveRunAt({ sendAt: body.sendAt });
      if (resolved.error || resolved.runAt === undefined) {
        res.status(400).json({ ok: false, error: resolved.error ?? "sendAt 無效" });
        return;
      }
      patch.runAt = resolved.runAt;
    }
    if (body.repeat !== undefined) {
      const repeatChecked = validateRepeat(body.repeat);
      if ("error" in repeatChecked) {
        res.status(400).json({ ok: false, error: repeatChecked.error });
        return;
      }
      patch.repeat = repeatChecked.repeat || null;
    }
    try {
      const svc = serviceFor(req);
      const job = svc.updateScheduled(id, patch);
      if (!job) {
        res.status(404).json({ ok: false, error: "找不到排程" });
        return;
      }
      res.json({ ok: true, job });
    } catch (error) {
      res.status(400).json({
        ok: false,
        error: error instanceof Error ? error.message : String(error),
      });
    }
  });
/**
 * P3 hook 投遞（含重試與連續失敗告警）。
 * 重試：指數退避（1s、2s、4s…），最多 hook.retries 次（預設 2）。
 * 連續失敗達門檻 → 走既有的多通道告警（notify/alert.ts）通知管理者（沒有告警通道就只寫 log）。
 */
async function deliverWithRetry(
  name: string,
  hook: HookConfig,
  run: () => Promise<void>,
  opts: { retries: number },
): Promise<{ ok: boolean; error?: string }> {
  const maxAttempts = Math.max(1, opts.retries + 1);
  let lastError = "";
  for (let attempt = 1; attempt <= maxAttempts; attempt++) {
    try {
      await run();
      noteHookOutcome(name, true);
      return { ok: true };
    } catch (error) {
      lastError = error instanceof Error ? error.message : String(error);
      if (attempt < maxAttempts) {
        const waitMs = Math.min(8000, 1000 * 2 ** (attempt - 1));
        logger.warn("hook 投遞失敗，重試中", { hook: name, attempt, waitMs, error: lastError });
        await new Promise((r) => setTimeout(r, waitMs));
      }
    }
  }
  const fails = noteHookOutcome(name, false);
  if (fails >= HOOK_ALERT_THRESHOLD) {
    void alertHookFailures(name, fails, lastError);
  }
  return { ok: false, error: lastError };
}

/** 連續投遞失敗告警（多通道；沒有通道時 alert.ts 會自己只寫 log）。 */
async function alertHookFailures(name: string, fails: number, error: string): Promise<void> {
  try {
    const { sendAlert } = await import("../notify/alert.js");
    await sendAlert(
      `[ImHook] hook 連續投遞失敗`,
      `hook「${name}」已連續失敗 ${fails} 次。\n最後錯誤：${error.slice(0, 300)}\n請檢查目標對話／平台狀態。`,
    );
    logger.error("hook 連續失敗告警已送出", { hook: name, fails });
  } catch (alertError) {
    logger.error("hook 連續失敗告警失敗", {
      hook: name,
      fails,
      error: alertError instanceof Error ? alertError.message : String(alertError),
    });
  }
}

/**
 * 解析 hook 的時間戳（epoch 秒或毫秒皆可，回毫秒；無法解析回 null）。
 * 兩種單位都收：呼叫端常見是秒（Unix time），但本專案其他地方的 X-Timestamp 用毫秒。
 */
function parseHookTimestampMs(value: string): number | null {
  const n = Number(value);
  if (!Number.isFinite(n) || n <= 0) return null;
  // 小於 1e11 一定是秒（毫秒時間戳約 1.7e12）。
  return n < 1e11 ? n * 1000 : n;
}

  // P2 跨專案通知閘道：POST /hook/:name —— 外部專案事件 → 依 hook 設定路由/渲染/投遞。
  app.post(
    "/hook/:name",
    ipGuard,
    rateLimit,
    async (req, res) => {
      const name = String(req.params.name ?? "").trim().toLowerCase();
      const hook = getHook(name);
      if (!hook) {
        res.status(404).json({ ok: false, error: "找不到 hook" });
        return;
      }
      if (hook.disabled) {
        res.status(409).json({ ok: false, error: "此 hook 已停用" });
        return;
      }
      // per-hook 簽章（設定了金鑰就必須簽；沒設定則走全域 webhook 驗證）。
      // 重放保護（預設開）：要 X-Hook-Timestamp＋X-Hook-Nonce，簽章含兩者。
      if (hook.secret) {
        const raw = (req as RawBodyRequest).rawBody ?? Buffer.from("");
        const provided = String(req.header("x-hook-signature") ?? "");
        const replayOn = hook.replay !== false;
        const timestamp = String(req.header("x-hook-timestamp") ?? "");
        const nonce = String(req.header("x-hook-nonce") ?? "");
        let expected: string;
        if (replayOn) {
          const parsed = parseHookTimestampMs(timestamp);
          if (parsed === null) {
            res.status(403).json({ ok: false, error: "缺少或無效的 X-Hook-Timestamp" });
            return;
          }
          const skewSec = Math.abs(Date.now() - parsed) / 1000;
          if (skewSec > config.hmacMaxSkewSec) {
            res.status(403).json({ ok: false, error: "時間戳記無效或已過期" });
            return;
          }
          if (!nonce) {
            res.status(403).json({ ok: false, error: "缺少 X-Hook-Nonce" });
            return;
          }
          if (isHookNonceSeen(nonce)) {
            logger.warn("hook 重放：nonce 重複", { hook: name, ip: req.ip });
            recordMetric("hook_auth_failures_total", 1, { hook: name, reason: "replay" });
            res.status(403).json({ ok: false, error: "重放的請求（nonce 重複）" });
            return;
          }
          expected = crypto
            .createHmac("sha256", hook.secret)
            .update(`${timestamp}.${nonce}.`)
            .update(raw)
            .digest("hex");
        } else {
          expected = crypto.createHmac("sha256", hook.secret).update(raw).digest("hex");
        }
        if (!provided || !safeEqual(provided, expected)) {
          logger.warn("hook 簽章驗證失敗", { hook: name, ip: req.ip });
          recordMetric("hook_auth_failures_total", 1, { hook: name, reason: "signature" });
          res.status(403).json({ ok: false, error: "簽章驗證失敗" });
          return;
        }
        // 簽章通過才記 nonce（避免無效簽章燒掉合法 nonce）。
        if (replayOn && nonce) rememberHookNonce(nonce);
      } else {
        verifyWebhookAuth(req, res, () => {
          // 驗證通過才往下（此處不再回應，交給後續流程）
        });
        if (res.headersSent) return;
        if (!webhookAuthEnabled()) {
          res.status(503).json({ ok: false, error: "此 hook 未設定金鑰，且全域 webhook 驗證未啟用" });
          return;
        }
      }
      const payload = asRecord(req.body) ?? {};
      // 冪等：優先 Idempotency-Key，否則用 payload.event_id。
      const idemKey =
        String(req.header("idempotency-key") ?? "").trim() ||
        (typeof payload.event_id === "string" ? payload.event_id.trim() : "");
      if (idemKey && !reserveIdempotency(`hook:${name}:${idemKey}`)) {
        res.json({ ok: true, duplicate: true, hook: name });
        return;
      }
      // per-hook 速率限制（壞掉的專案不該炸掉你的對話）。
      const ratePerMin = hook.ratePerMin ?? 30;
      if (!allowHookDelivery(name, ratePerMin)) {
        logger.warn("hook 超過速率上限", { hook: name, ratePerMin, ip: req.ip });
        recordMetric("hook_rate_limited_total", 1, { hook: name });
        audit(req, "hook.ratelimited", `${name}（上限 ${ratePerMin}/分）`);
        res.status(429).json({ ok: false, error: `此 hook 超過速率上限（${ratePerMin} 次／分鐘）` });
        return;
      }
      // 降噪條件
      const filter = matchesHookFilters(hook, payload);
      if (!filter.pass) {
        audit(req, "hook.filtered", `${name}：${filter.reason ?? "條件不符"}`);
        res.json({ ok: true, skipped: true, hook: name, reason: filter.reason });
        return;
      }
      // 範本渲染（空範本則用 body.text）
      const body = asRecord(req.body) ?? {};
      const text = hook.template
        ? renderHookTemplate(hook.template, payload)
        : typeof body.text === "string"
          ? body.text
          : "";
      const svc = getService(hook.platform as Platform);
      if (!svc) {
        res.status(503).json({ ok: false, error: `平台未啟用：${hook.platform}` });
        return;
      }
      const input: SendInput = { to: hook.to, text };
      if (typeof body.image === "string") input.image = body.image;
      if (typeof body.file === "string") input.file = body.file;
      if (typeof body.filename === "string") input.filename = body.filename;

      // P3：hook 可指名跑一支技能（外部事件 → 技能 → 用技能輸出推播）。
      if (hook.skill) {
        const args = hook.skillArgs ? renderHookTemplate(hook.skillArgs, payload) : "";
        const run = async (): Promise<void> => {
          const result = await runHookSkill({ skillId: hook.skill as string, args, chat: hook.to, platform: hook.platform as Platform });
          if (!result.ok) throw new Error(result.error ?? "技能執行失敗");
        };
        // 重試（指數退避）；技能失敗也重試（外部服務偶發失敗常見）。
        const outcome = await deliverWithRetry(name, hook, run, { retries: hook.retries ?? 2 });
        if (outcome.ok) {
          audit(req, "hook.skill", `${name} → 技能 ${hook.skill}`);
          res.json({ ok: true, hook: name, skill: hook.skill, delivered: true, platform: hook.platform, to: hook.to });
        } else {
          audit(req, "hook.failed", `${name}：${outcome.error ?? "失敗"}`);
          res.status(502).json({ ok: false, error: outcome.error ?? "技能執行失敗" });
        }
        return;
      }
      if (!text.trim()) {
        res.status(400).json({ ok: false, error: "渲染後內容為空（檢查範本或 body.text）" });
        return;
      }

      // 排程：body 帶 runAt／sendAt（未來時間）→ 交給平台的 scheduler（會落盤、重啟不丟）。
      const runAtRaw = body.runAt ?? body.sendAt;
      if (runAtRaw !== undefined && runAtRaw !== null && runAtRaw !== "") {
        const resolved = resolveRunAt({ sendAt: runAtRaw });
        if (resolved.error || resolved.runAt === undefined) {
          res.status(400).json({ ok: false, error: resolved.error ?? "runAt 無效" });
          return;
        }
        let repeat: string | undefined;
        if (body.repeat !== undefined) {
          const repeatChecked = validateRepeat(body.repeat);
          if ("error" in repeatChecked) {
            res.status(400).json({ ok: false, error: repeatChecked.error });
            return;
          }
          repeat = repeatChecked.repeat || undefined;
        }
        try {
          const job = svc.schedule([input], resolved.runAt, repeat);
          addDeliveryRecord(name, {
            at: Date.now(),
            status: "scheduled",
            ok: true,
            platform: hook.platform,
            target: hook.to,
          });
          audit(req, "hook.scheduled", `${name} → ${hook.platform}/${hook.to} @ ${job.runAt}`);
          recordMetric("hook_deliveries_total", 1, { hook: name, platform: hook.platform, result: "scheduled" });
          res.json({ ok: true, hook: name, scheduled: true, id: job.id, runAt: job.runAt, repeat: job.repeat });
        } catch (error) {
          const message = error instanceof Error ? error.message : String(error);
          res.status(400).json({ ok: false, error: message });
        }
        return;
      }

      // 非同步：立刻回 202，背景投遞（狀態可查 GET /hooks/:name/deliveries）。
      if (hook.async === true) {
        const deliveryId = addDeliveryRecord(name, {
          at: Date.now(),
          status: "pending",
          ok: false,
          platform: hook.platform,
          target: hook.to,
        });
        void (async () => {
          // 非同步也走同一套重試與告警（背景執行，呼叫端不受影響）。
          const outcome = await deliverWithRetry(name, hook, async () => {
            await svc.sendAdvanced([input]);
          }, { retries: hook.retries ?? 2 });
          if (outcome.ok) {
            updateDeliveryRecord(name, deliveryId, { status: "delivered", ok: true, finishedAt: Date.now() });
            recordHookDelivery(name, { ok: true, target: hook.to });
            recordMetric("hook_deliveries_total", 1, { hook: name, platform: hook.platform, result: "ok" });
            logger.info("hook 投遞完成（非同步）", { hook: name, platform: hook.platform });
          } else {
            updateDeliveryRecord(name, deliveryId, { status: "failed", ok: false, error: outcome.error, finishedAt: Date.now() });
            recordHookDelivery(name, { ok: false, error: outcome.error, target: hook.to });
            recordMetric("hook_deliveries_total", 1, { hook: name, platform: hook.platform, result: "fail" });
            logger.error("hook 投遞失敗（非同步）", { hook: name, error: outcome.error });
          }
        })();
        res.status(202).json({ ok: true, hook: name, accepted: true, deliveryId, platform: hook.platform, to: hook.to });
        return;
      }

      // 同步投遞（含重試；失敗會連續計數並在達門檻時告警）。
      const outcome = await deliverWithRetry(
        name,
        hook,
        async () => {
          await svc.sendAdvanced([input]);
        },
        { retries: hook.retries ?? 2 },
      );
      if (outcome.ok) {
        recordHookDelivery(name, { ok: true, target: hook.to });
        addDeliveryRecord(name, {
          at: Date.now(),
          status: "delivered",
          ok: true,
          platform: hook.platform,
          target: hook.to,
        });
        audit(req, "hook.deliver", `${name} → ${hook.platform}/${hook.to}`);
        recordMetric("hook_deliveries_total", 1, { hook: name, platform: hook.platform, result: "ok" });
        res.json({ ok: true, hook: name, delivered: true, platform: hook.platform, to: hook.to });
      } else {
        const message = outcome.error ?? "投遞失敗";
        recordHookDelivery(name, { ok: false, error: message, target: hook.to });
        addDeliveryRecord(name, {
          at: Date.now(),
          status: "failed",
          ok: false,
          error: message,
          platform: hook.platform,
          target: hook.to,
        });
        audit(req, "hook.failed", `${name}：${message}`);
        recordMetric("hook_deliveries_total", 1, { hook: name, platform: hook.platform, result: "fail" });
        res.status(502).json({ ok: false, error: message });
      }
    },
  );
  // hook 管理 API（admin）。
  app.get("/hooks.json", statusAccess, requireSessionOrApi("read"), (_req, res) => {
    res.set("Cache-Control", "no-store");
    res.json({
      hooks: listHooks().map((h) => ({ ...h, secret: h.secret ? "****" : undefined })),
    });
  });
  // 預覽：只渲染不送出（管理頁的「預覽」按鈕用；告訴管理者會不會被送、會長什麼樣）。
  app.post("/hooks/:name/preview", statusAccess, requireSessionOrApi("read"), (req, res) => {
    const name = String(req.params.name ?? "").trim().toLowerCase();
    const hook = getHook(name);
    if (!hook) {
      res.status(404).json({ ok: false, error: "找不到 hook" });
      return;
    }
    const payload = asRecord(req.body) ?? {};
    const filter = matchesHookFilters(hook, payload);
    const text = hook.template
      ? renderHookTemplate(hook.template, payload)
      : typeof payload.text === "string"
        ? payload.text
        : "";
    res.json({
      ok: true,
      hook: name,
      wouldSend: filter.pass && Boolean(text.trim()) && !hook.disabled,
      skipped: !filter.pass,
      reason: filter.reason,
      rendered: text,
      skill: hook.skill ?? null,
      skillArgs: hook.skill ? renderHookTemplate(hook.skillArgs ?? "", payload) : null,
      disabled: hook.disabled === true,
    });
  });
  // 測試：實際送出一則（管理頁的「實際送出」；走同一投遞路徑含重試）。
  app.post("/hooks/:name/test", statusAccess, requireSessionOrApi("admin"), requireSameOrigin, async (req, res) => {
    const name = String(req.params.name ?? "").trim().toLowerCase();
    const hook = getHook(name);
    if (!hook) {
      res.status(404).json({ ok: false, error: "找不到 hook" });
      return;
    }
    const payload = asRecord(req.body) ?? {};
    const filter = matchesHookFilters(hook, payload);
    if (!filter.pass) {
      res.json({ ok: true, skipped: true, hook: name, reason: filter.reason });
      return;
    }
    const svc = getService(hook.platform as Platform);
    if (!svc) {
      res.status(503).json({ ok: false, error: `平台未啟用：${hook.platform}` });
      return;
    }
    const text = hook.template
      ? renderHookTemplate(hook.template, payload)
      : typeof payload.text === "string"
        ? payload.text
        : "";
    if (!text.trim()) {
      res.status(400).json({ ok: false, error: "渲染後內容為空（檢查範本或 body.text）" });
      return;
    }
    const outcome = await deliverWithRetry(
      name,
      hook,
      async () => {
        await svc.sendAdvanced([{ to: hook.to, text }]);
      },
      { retries: hook.retries ?? 2 },
    );
    audit(req, "hook.test", `${name} → ${hook.platform}/${hook.to}`);
    if (outcome.ok) {
      res.json({ ok: true, hook: name, delivered: true, platform: hook.platform, to: hook.to, text });
    } else {
      res.status(502).json({ ok: false, error: outcome.error ?? "投遞失敗" });
    }
  });
  // 某 hook 的投遞紀錄（含非同步的 pending／完成狀態）。
  app.get("/hooks/:name/deliveries", statusAccess, requireSessionOrApi("read"), (req, res) => {
    res.set("Cache-Control", "no-store");
    const name = String(req.params.name ?? "").trim().toLowerCase();
    if (!getHook(name)) {
      res.status(404).json({ ok: false, error: "找不到 hook" });
      return;
    }
    res.json({ hook: name, deliveries: getDeliveryRecords(name) });
  });
  app.post("/hooks", statusAccess, requireSessionOrApi("admin"), requireSameOrigin, (req, res) => {
    const body = asRecord(req.body) ?? {};
    const result = upsertHook(body as Partial<HookConfig> & { name?: string; regenerateSecret?: boolean });
    if (!result.ok) {
      res.status(400).json({ ok: false, error: result.error });
      return;
    }
    audit(req, "hooks.upsert", result.hook.name);
    res.json({
      ok: true,
      hook: { ...result.hook, secret: result.hook.secret ? "****" : undefined },
      // 金鑰只這一次回傳（之後列表只顯示 ****；丢了可 regenerateSecret）。
      ...(result.secret ? { secret: result.secret } : {}),
    });
  });
  app.delete("/hooks/:name", statusAccess, requireSessionOrApi("admin"), requireSameOrigin, (req, res) => {
    const name = String(req.params.name ?? "").trim().toLowerCase();
    if (!deleteHook(name)) {
      res.status(404).json({ ok: false, error: "找不到 hook" });
      return;
    }
    audit(req, "hooks.delete", name);
    res.json({ ok: true });
  });
  app.post(
    "/webhook",
    ipGuard,
    rateLimit,
    verifyWebhookAuth,
    makeWebhookSender(() => line),
  );
  // Telegram 發送端點：語意與 /webhook 相同，走 Telegram 服務。
  app.post(
    "/webhook/tg",
    ipGuard,
    rateLimit,
    verifyWebhookAuth,
    makeWebhookSender(() => getService("telegram")),
  );
  // WhatsApp 發送端點：語意與 /webhook 相同，走 WhatsApp 服務。
  app.post(
    "/webhook/wa",
    ipGuard,
    rateLimit,
    verifyWebhookAuth,
    makeWebhookSender(() => getService("whatsapp")),
  );
  // Teams 發送端點：語意與 /webhook 相同，走 Teams 服務。
  app.post(
    "/webhook/teams",
    ipGuard,
    rateLimit,
    verifyWebhookAuth,
    makeWebhookSender(() => getService("teams")),
  );
  // Discord 發送端點：語意與 /webhook 相同（收訊走 Gateway 長連線，非 webhook）。
  app.post(
    "/webhook/discord",
    ipGuard,
    rateLimit,
    verifyWebhookAuth,
    makeWebhookSender(() => getService("discord")),
  );
  // E2：LINE 官方接收端點（Messaging API webhook；路徑維持不變，因它已填在 LINE Console）。
  // 驗 X-Line-Signature = base64(HMAC-SHA256(rawBody, channelSecret))。
  // channel secret 未設定就直接拒絕——這是該端點唯一的來源驗證，不做「未設定就放行」。
  app.post("/line-official/webhook", rateLimit, (req, res) => {
    const service = getService("line");
    if (!service || config.line.mode !== "official" || !config.line.official.channelAccessToken.trim()) {
      res.status(503).json({ ok: false, error: "LINE 官方模式未啟用（line.mode 需為 official）" });
      return;
    }
    const secret = config.line.official.channelSecret.trim();
    if (!secret) {
      logger.error("LINE 官方 webhook 拒絕：未設定 channel secret（LINE_OFFICIAL_CHANNEL_SECRET）");
      res.status(503).json({ ok: false, error: "未設定 channel secret，無法驗證來源" });
      return;
    }
    const rawBody = (req as RawBodyRequest).rawBody;
    const signature = req.header("x-line-signature") ?? "";
    if (!rawBody || !verifyLineSignature(rawBody, signature, secret)) {
      logger.warn("LINE 官方 webhook 簽章不符", { ip: clientIp(req) });
      res.status(403).json({ ok: false });
      return;
    }
    // 先落地再回 200：崩潰時仍可追溯（見 messaging/inbox.ts）。
    persistInbound("line", req.body);
    // LINE 要求盡快回 200，否則會重送；實際處理非同步進行。
    res.json({ ok: true });
    void Promise.resolve(service.handleIncoming?.(req.body)).catch((error: unknown) => {
      logger.error("LINE 官方 webhook 處理失敗", { error: error instanceof Error ? error.message : String(error) });
    });
  });
  // E2：公開媒體（LINE 只收 HTTPS URL）。路徑帶 HMAC 簽章與時效，僅限上傳／快取目錄內的檔案。
  app.get("/media/:exp/:sig/:name", (req, res) => {
    const exp = Number(req.params.exp);
    const sig = String(req.params.sig ?? "");
    const name = String(req.params.name ?? "");
    if (!verifyMediaSignature(exp, sig, name)) {
      res.status(403).json({ ok: false, error: "無效或過期的媒體連結" });
      return;
    }
    const file = resolveMediaFile(name);
    if (!file) {
      res.status(404).json({ ok: false, error: "檔案不存在" });
      return;
    }
    res.set("Cache-Control", `public, max-age=${Math.max(0, exp - Math.floor(Date.now() / 1000))}`);
    res.type(mimeForName(name));
    res.sendFile(file, (error) => {
      if (error) logger.warn("媒體檔案送出失敗", { name, error: String(error) });
    });
  });
  // Telegram 接收端點：由 Telegram Bot API 推送 update 進來，驗 X-Telegram-Bot-Api-Secret-Token。
  app.post("/tg/update", rateLimit, (req, res) => {
    const service = getService("telegram");
    if (!service || !config.telegram.enabled || !config.telegram.botToken.trim()) {
      res.status(503).json({ ok: false, error: "Telegram 未啟用" });
      return;
    }
    const expected = config.telegram.secretToken.trim();
    if (expected) {
      const provided = req.header("x-telegram-bot-api-secret-token") ?? "";
      if (!constantTimeEqual(provided, expected)) {
        logger.warn("Telegram update 密鑰不符", { ip: clientIp(req) });
        res.status(403).json({ ok: false });
        return;
      }
    }
    // 先落地再回 200：崩潰時仍可追溯（見 messaging/inbox.ts）。
    persistInbound("telegram", req.body);
    // 先回 200 避免 Telegram 重送；實際處理非同步進行。
    res.json({ ok: true });
    void Promise.resolve(service.handleIncoming?.(req.body)).catch((error: unknown) => {
      logger.error("Telegram update 處理失敗", {
        error: error instanceof Error ? error.message : String(error),
      });
    });
  });
  // WhatsApp 接收端點。
  // GET：Meta 訂閱驗證（hub.mode=subscribe、hub.verify_token、hub.challenge）。
  app.get("/wa/webhook", (req, res) => {
    // Web（個人帳號）模式不需要 Meta webhook。
    if (config.whatsapp.mode !== "cloud") {
      res.status(503).json({ ok: false, error: "WhatsApp 為個人帳號模式，不使用 webhook" });
      return;
    }
    const mode = req.query["hub.mode"];
    const token = req.query["hub.verify_token"];
    const challenge = req.query["hub.challenge"];
    const expected = config.whatsapp.verifyToken.trim();
    if (mode === "subscribe" && expected && token === expected) {
      res
        .status(200)
        .type("text/plain")
        .send(String(challenge ?? ""));
      return;
    }
    logger.warn("WhatsApp webhook 驗證失敗", { ip: clientIp(req) });
    res.sendStatus(403);
  });
  // POST：接收訊息，驗 X-Hub-Signature-256（sha256=HMAC-SHA256(appSecret, rawBody)）。
  app.post("/wa/webhook", rateLimit, (req, res) => {
    const service = getService("whatsapp");
    if (config.whatsapp.mode !== "cloud") {
      res.status(503).json({ ok: false, error: "WhatsApp 為個人帳號模式，不使用 webhook" });
      return;
    }
    if (
      !service ||
      !config.whatsapp.enabled ||
      !config.whatsapp.accessToken.trim() ||
      !config.whatsapp.phoneNumberId.trim()
    ) {
      res.status(503).json({ ok: false, error: "WhatsApp 未啟用" });
      return;
    }
    const appSecret = config.whatsapp.appSecret.trim();
    if (appSecret) {
      const rawBody = (req as RawBodyRequest).rawBody;
      const signature = req.header("x-hub-signature-256") ?? "";
      if (!rawBody || !verifyWhatsAppSignature(rawBody, signature, appSecret)) {
        logger.warn("WhatsApp webhook 簽章不符", { ip: clientIp(req) });
        res.status(403).json({ ok: false });
        return;
      }
    }
    // 先落地再回 200：崩潰時仍可追溯（見 messaging/inbox.ts）。
    persistInbound("whatsapp", req.body);
    // 先回 200 避免 Meta 重送；實際處理非同步進行。
    res.json({ ok: true });
    void Promise.resolve(service.handleIncoming?.(req.body)).catch((error: unknown) => {
      logger.error("WhatsApp webhook 處理失敗", {
        error: error instanceof Error ? error.message : String(error),
      });
    });
  });
  // Teams 接收端點：由 Bot Connector 推送 activity 進來，驗 Bearer JWT（公開金鑰驗簽＋audience＝App ID）。
  app.post("/teams/messages", rateLimit, async (req, res) => {
    const service = getService("teams");
    if (!service || !config.teams.enabled || !config.teams.appId.trim() || !config.teams.appPassword.trim()) {
      res.status(503).json({ ok: false, error: "Teams 未啟用" });
      return;
    }
    const auth = req.header("authorization") ?? "";
    const ok = await verifyTeamsJwt(auth, config.teams.appId.trim()).catch(() => false);
    if (!ok) {
      logger.warn("Teams activity 驗證失敗", { ip: clientIp(req) });
      res.status(403).json({ ok: false });
      return;
    }
    // 先落地再回 200：崩潰時仍可追溯（見 messaging/inbox.ts）。
    persistInbound("teams", req.body);
    // 先回 200 避免重送；實際處理非同步進行。
    res.json({ ok: true });
    void Promise.resolve(service.handleIncoming?.(req.body)).catch((error: unknown) => {
      logger.error("Teams activity 處理失敗", {
        error: error instanceof Error ? error.message : String(error),
      });
    });
  });
  const errorHandler: ErrorRequestHandler = (err, req, res, _next) => {
    const status =
      typeof err?.status === "number" ? err.status : typeof err?.statusCode === "number" ? err.statusCode : 500;
    if (status >= 400 && status < 500) {
      logger.warn("請求錯誤", {
        ip: req.ip,
        path: req.path,
        status,
        error: err instanceof Error ? err.message : String(err),
      });
      const message = err?.type === "entity.parse.failed" ? "JSON 格式錯誤" : "請求格式錯誤";
      res.status(status).json({ ok: false, error: message });
      return;
    }
    logger.error("未處理的錯誤", {
      ip: req.ip,
      path: req.path,
      error: err instanceof Error ? err.message : String(err),
    });
    res.status(500).json({ ok: false, error: "內部錯誤" });
  };
  app.use(errorHandler);
  return app;
}
//# sourceMappingURL=server.js.map
