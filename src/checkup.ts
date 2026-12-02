import { existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { config } from "./config.js";
import { logger } from "./logger.js";
import { listServices } from "./messaging/services.js";
import { listSkills } from "./skills/index.js";
import { effectiveTriggers } from "./skills/help.js";
import { findTriggerConflicts } from "./messaging/dispatch.js";
import { getOutboundBlocked, getOutboundStats, isHostDegraded } from "./net.js";
import { getStore } from "./store/index.js";
import { getMessages } from "./messages.js";
import { formatInTz } from "./time.js";
import { isLang, tr } from "./i18n.js";

/**
 * P1-1 首次設定健檢：把「部署是否正確」收斂成一頁檢查清單，
 * 每項給現況（detail）＋怎麼修（fix）。資料走既有零件
 *（healthCheck、findTriggerConflicts、listScheduled、inbound 落檔），不重複造。
 */

export interface CheckItem {
  id: string;
  ok: boolean;
  name: string;
  detail: string;
  fix: string;
}

export interface CheckupReport {
  at: string;
  items: CheckItem[];
}

async function withTimeout<T>(task: Promise<T>, ms: number): Promise<T | null> {
  let timer: NodeJS.Timeout | undefined;
  try {
    return await Promise.race([
      task,
      new Promise<null>((resolve) => {
        timer = setTimeout(() => resolve(null), ms);
      }),
    ]);
  } finally {
    if (timer) clearTimeout(timer);
  }
}

function lang(): "zh" | "en" | "ja" {
  const l = config.language;
  return isLang(l) ? l : "zh";
}

async function checkPlatforms(): Promise<CheckItem[]> {
  const services = listServices();
  if (services.length === 0) {
    return [{ id: "platforms", ok: false, name: tr(lang(), "ck_platforms"), detail: tr(lang(), "ck_no_platform"), fix: tr(lang(), "fix_platform") }];
  }
  const items: CheckItem[] = [];
  for (const svc of services) {
    try {
      const ok = await withTimeout(Promise.resolve().then(() => svc.healthCheck()), 10_000);
      items.push({
        id: `platform:${svc.platform}`,
        ok: ok === true,
        name: `${tr(lang(), "ck_platforms")}（${svc.platform}）`,
        detail: ok === true ? "OK" : ok === null ? tr(lang(), "ck_timeout") : tr(lang(), "ck_unhealthy"),
        fix: tr(lang(), "fix_platform"),
      });
    } catch (error) {
      items.push({
        id: `platform:${svc.platform}`,
        ok: false,
        name: `${tr(lang(), "ck_platforms")}（${svc.platform}）`,
        detail: error instanceof Error ? error.message.slice(0, 120) : String(error).slice(0, 120),
        fix: tr(lang(), "fix_platform"),
      });
    }
  }
  return items;
}

function checkConflicts(): CheckItem {
  const input = listSkills()
    .filter((def) => def.triggerMode !== "any")
    .map((def) => {
      const entry = config.skills.find((s) => s.id === def.id);
      const triggers = effectiveTriggers(entry ?? {}, def);
      return {
        id: def.id,
        enabled: entry?.enabled ?? false,
        // 有效觸發詞（停用/改掉的別名不算，否則關掉別名後警告還在，使用者會困惑）。
        words: triggers.map((t) => t.text),
        primaries: triggers.map((t) => t.primary),
      };
    });
  const conflicts = findTriggerConflicts(input);
  return {
    id: "conflicts",
    ok: conflicts.length === 0,
    name: tr(lang(), "ck_conflicts"),
    detail: conflicts.length === 0 ? "OK" : conflicts.map((c) => `「${c.word}」：${c.owners.join(" ↔ ")}`).join("；"),
    fix: tr(lang(), "fix_conflicts"),
  };
}

function checkScheduler(): CheckItem {
  try {
    let jobs = 0;
    let pending = 0;
    let failed = 0;
    const failedSamples: string[] = [];
    const plats: string[] = [];
    for (const svc of listServices()) {
      const list = svc.listScheduled();
      jobs += list.length;
      plats.push(svc.platform);
      for (const job of list) {
        if (!job.lastError) continue;
        failed++;
        if (failedSamples.length < 3) failedSamples.push(`${job.summary || job.id}：${job.lastError}`);
      }
      try {
        pending += svc.getQueueStats().pending;
      } catch {
        // 單一平台取不到不拖累整項
      }
    }
    return {
      id: "scheduler",
      // 有失敗保留的任務（lastError）就是異常，不能一律 ok:true。
      ok: failed === 0,
      name: tr(lang(), "ck_scheduler"),
      detail: `${plats.join("、") || "—"}：${jobs} ${tr(lang(), "ck_jobs")}，${tr(lang(), "ck_queue")} ${pending}` +
        (failed > 0 ? `；失敗 ${failed}：${failedSamples.join("、")}` : ""),
      fix: tr(lang(), "fix_scheduler"),
    };
  } catch (error) {
    return {
      id: "scheduler",
      ok: false,
      name: tr(lang(), "ck_scheduler"),
      detail: error instanceof Error ? error.message.slice(0, 120) : String(error).slice(0, 120),
      fix: tr(lang(), "fix_scheduler"),
    };
  }
}

function checkStorage(): CheckItem {
  try {
    // 不只測排程目錄：設定／資料庫／上傳／log／session 都要能寫，
    // 否則容器與 host 掛載不一致時會「改了設定卻沒生效」。
    const targets: Array<[string, string]> = [
      ["schedules", dirname(config.schedulesPath)],
      ["settings", dirname(config.settingsPath)],
      ["db", dirname(config.dbPath)],
      ["uploads", config.uploadsPath],
      ["log", dirname(config.logFile)],
      ["session", dirname(config.line.storagePath)],
    ];
    const failed: string[] = [];
    const seen = new Set<string>();
    for (const [label, dir] of targets) {
      if (!dir || seen.has(dir)) continue;
      seen.add(dir);
      try {
        mkdirSync(dir, { recursive: true });
        const probe = join(dir, `.writetest-${process.pid}-${label}`);
        writeFileSync(probe, "ok", "utf8");
        const back = readFileSync(probe, "utf8");
        rmSync(probe, { force: true });
        if (back !== "ok") failed.push(label);
      } catch {
        failed.push(label);
      }
    }
    return {
      id: "storage",
      ok: failed.length === 0,
      name: tr(lang(), "ck_storage"),
      detail: failed.length === 0 ? `${seen.size} 個目錄皆可寫` : `不可寫：${failed.join("、")}`,
      fix: tr(lang(), "fix_storage"),
    };
  } catch (error) {
    return {
      id: "storage",
      ok: false,
      name: tr(lang(), "ck_storage"),
      detail: error instanceof Error ? error.message.slice(0, 120) : String(error).slice(0, 120),
      fix: tr(lang(), "fix_storage"),
    };
  }
}

function checkAlert(): CheckItem {
  const smtp = config.smtp?.host?.trim();
  const hooks = config.alert?.webhookUrls ?? [];
  const parts: string[] = [];
  if (smtp) parts.push(`Email（${smtp}）`);
  if (hooks.length > 0) parts.push(`${hooks.length} ${tr(lang(), "ck_hook")}`);
  return {
    id: "alert",
    ok: parts.length > 0,
    name: tr(lang(), "ck_alert"),
    detail: parts.length > 0 ? parts.join("、") : tr(lang(), "ck_no_alert"),
    fix: tr(lang(), "fix_alert"),
  };
}

function checkOutbound(): CheckItem {
  const enforcing = config.outboundEnforce;
  const listed = config.outboundAllowlist.length > 0 || config.outboundBlocklist.length > 0;
  const mode = !listed ? tr(lang(), "ck_policy_off") : enforcing ? tr(lang(), "ck_policy_on") : tr(lang(), "ck_policy_watch");
  const blocked = getOutboundBlocked();
  const degraded = getOutboundStats()
    .filter((s) => isHostDegraded(s.host))
    .map((s) => s.host);
  const parts = [mode];
  if (blocked.length > 0) parts.push(`${tr(lang(), "ck_blocked")}: ${blocked.map((b) => `${b.host}×${b.count}`).join("、")}`);
  if (degraded.length > 0) parts.push(`${tr(lang(), "ck_degraded")}: ${degraded.join("、")}`);
  return {
    id: "outbound",
    // 有被封鎖或降級的主機就是異常（政策是否 enforcing 不影響這點）。
    ok: blocked.length === 0 && degraded.length === 0,
    name: tr(lang(), "ck_outbound"),
    detail: parts.join("；"),
    fix: tr(lang(), "fix_outbound"),
  };
}

/**
 * 這個 chatType 屬於哪個平台。
 * - 有 platform 欄位 → 直接用（統一訊息層的新寫法）。
 * - chatType 是平台名 → 用它（其他平台一直這樣寫）。
 * - chatType 是 USER/GROUP/ROOM → 舊版 LINE 個人帳號模式寫的（那時沒有 platform 欄位）→ 算 line。
 */
function platformOfRow(row: { platform?: unknown; chatType?: unknown }): string {
  const p = typeof row.platform === "string" ? row.platform.trim().toLowerCase() : "";
  if (p) return p;
  const t = typeof row.chatType === "string" ? row.chatType.trim().toLowerCase() : "";
  if (t === "user" || t === "group" || t === "room") return "line";
  return t;
}

/** 各平台最近一次進站時間（統一訊息層 + webhook 落地檔，兩邊取較新的）。 */
function lastInboundByPlatform(): Map<string, number> {
  const last = new Map<string, number>();
  const put = (platform: string, iso: string): void => {
    if (!platform) return;
    const t = Date.parse(iso);
    if (!Number.isFinite(t)) return;
    const cur = last.get(platform) ?? 0;
    if (t > cur) last.set(platform, t);
  };
  // 1a) 統一訊息層的記憶體 ring（未開 MESSAGES_PERSIST 時也只有這裡有資料）
  try {
    for (const row of getMessages()) {
      if (typeof row.time !== "string") continue;
      put(platformOfRow(row), row.time);
    }
  } catch (error) {
    logger.warn("健檢讀取記憶體訊息失敗", { error: String(error) });
  }
  // 1b) 統一訊息層的落地資料（開了 MESSAGES_PERSIST 才會有；重啟後仍可查歷史）
  try {
    const rows = getStore().query("messages", { limit: 500, orderDesc: true });
    for (const row of rows) {
      const time = typeof row.time === "string" ? row.time : "";
      if (!time) continue;
      put(platformOfRow(row as { platform?: unknown; chatType?: unknown }), time);
    }
  } catch (error) {
    logger.warn("健檢讀取統一訊息層失敗", { error: String(error) });
  }
  // 2) webhook 落地檔（只有走 webhook 的平台會寫）
  try {
    if (existsSync(config.inboundQueuePath)) {
      const lines = readFileSync(config.inboundQueuePath, "utf8").split("\n").filter(Boolean);
      for (const line of lines.slice(-300)) {
        try {
          const r = JSON.parse(line) as { time?: unknown; platform?: unknown };
          if (typeof r.time === "string" && typeof r.platform === "string") put(r.platform.trim().toLowerCase(), r.time);
        } catch {
          // 壞行跳過
        }
      }
    }
  } catch (error) {
    logger.warn("健檢讀取進站紀錄失敗", { error: String(error) });
  }
  return last;
}

/** 該平台是不是走長連線（沒有 webhook URL 可查）。 */
function isLongConnectionPlatform(platform: string): boolean {
  if (platform === "line") return config.line.mode !== "official";
  if (platform === "whatsapp") return config.whatsapp.mode === "web";
  if (platform === "discord") return true;
  return false;
}

function checkInbound(): CheckItem {
  const plats = listServices().map((s) => s.platform);
  const lastByPlatform = lastInboundByPlatform();
  // 依設定時區顯示（原本直接切 UTC 字串，會比本地時間少 8 小時）。
  const fmt = (ms: number): string => formatInTz(new Date(ms)).slice(0, 16).replace("T", " ");
  const unseen = plats.filter((p) => !lastByPlatform.has(p));
  const detail =
    plats.length === 0
      ? tr(lang(), "ck_no_platform")
      : plats.map((p) => `${p}：${lastByPlatform.has(p) ? fmt(lastByPlatform.get(p) as number) : tr(lang(), "ck_no_inbound")}`).join("；");
  // 修法提示：長連線平台與 webhook 平台不一樣（長連線沒有 webhook URL 可查）。
  const longConn = unseen.filter((p) => isLongConnectionPlatform(p));
  const fix =
    unseen.length === 0
      ? tr(lang(), "fix_inbound")
      : longConn.length > 0
        ? tr(lang(), "fix_inbound_longconn")
        : tr(lang(), "fix_inbound");
  return {
    id: "inbound",
    ok: unseen.length === 0,
    name: tr(lang(), "ck_inbound"),
    detail,
    fix,
  };
}

/** 跑完全部檢查（單項逾時／例外只壞自己，不拖累整份報告）。 */
export async function runCheckup(): Promise<CheckupReport> {
  const items: CheckItem[] = [];
  for (const fn of [checkPlatforms]) {
    try {
      items.push(...(await fn()));
    } catch (error) {
      items.push({
        id: "platforms",
        ok: false,
        name: tr(lang(), "ck_platforms"),
        detail: error instanceof Error ? error.message.slice(0, 120) : String(error).slice(0, 120),
        fix: tr(lang(), "fix_platform"),
      });
    }
  }
  for (const fn of [checkConflicts, checkScheduler, checkStorage, checkAlert, checkOutbound, checkInbound]) {
    try {
      items.push(fn());
    } catch (error) {
      items.push({
        id: "unknown",
        ok: false,
        name: fn.name,
        detail: error instanceof Error ? error.message.slice(0, 120) : String(error).slice(0, 120),
        fix: "",
      });
    }
  }
  return { at: new Date().toISOString(), items };
}
