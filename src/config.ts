import "dotenv/config";
import { z } from "zod";
import type { Device } from "@evex/linejs/base";

export const DEVICES = [
  "DESKTOPWIN",
  "DESKTOPMAC",
  "ANDROID",
  "ANDROIDSECONDARY",
  "IOS",
  "IOSIPAD",
  "WATCHOS",
  "WEAROS",
] as const;

function boolDefault(fallback: boolean) {
  return z
    .string()
    .optional()
    .transform((value) => {
      if (value === undefined || value === "") return fallback;
      return ["1", "true", "yes", "on"].includes(value.toLowerCase());
    });
}

const schema = z.object({
  PORT: z.coerce.number().int().positive().default(8090),
  SETTINGS_PATH: z.string().default("./settings.json"),
  ALLOWED_IPS: z.string().default(""),
  HMAC_SECRET: z.string().trim().default(""),
  HMAC_ENABLED: boolDefault(true),
  HMAC_MAX_SKEW_SEC: z.coerce.number().int().nonnegative().default(300),
  /** 嚴格 HMAC：nonce 必填且納入簽章（timestamp.nonce.body），防重放；預設 false 保留舊客戶端。 */
  HMAC_REQUIRE_NONCE: boolDefault(false),
  WEBHOOK_TOKEN: z.string().trim().default(""),
  WEBHOOK_TOKEN_ENABLED: boolDefault(true),
  API_TOKEN: z.string().trim().default(""),
  API_TOKEN_ENABLED: boolDefault(true),
  STATUS_PUBLIC: boolDefault(true),
  ADMIN_PRIVATE_ONLY: boolDefault(false),
  STATUS_USER: z.string().default(""),
  STATUS_PASS: z.string().default(""),
  AUTH_PATH: z.string().default("./data/auth.json"),
  LANGUAGE: z.enum(["zh", "en", "ja"]).default("zh"),
  TIMEZONE: z.string().default("Asia/Taipei"),
  LINE_DEVICE: z.enum(DEVICES).default("DESKTOPWIN"),
  LINE_DEVICE_NAME: z.string().default("ImHook"),
  LINE_MODEL_NAME: z.string().default("ImHook"),
  // E2：LINE 帳號模式擇一（仿 WhatsApp 的 cloud/web）。personal = selfbot 個人帳號，official = Messaging API。
  LINE_MODE: z.enum(["personal", "official"]).default("personal"),
  STORAGE_PATH: z.string().default("./storage.json"),
  TARGETS: z.string().default(""),
  TELEGRAM_ENABLED: boolDefault(false),
  TELEGRAM_BOT_TOKEN: z.string().trim().default(""),
  TELEGRAM_SECRET_TOKEN: z.string().trim().default(""),
  TELEGRAM_WEBHOOK_URL: z.string().trim().default(""),
  TELEGRAM_TARGETS: z.string().default(""),
  WHATSAPP_ENABLED: boolDefault(false),
  WHATSAPP_MODE: z.enum(["cloud", "web"]).default("cloud"),
  WHATSAPP_PHONE_NUMBER_ID: z.string().trim().default(""),
  WHATSAPP_ACCESS_TOKEN: z.string().trim().default(""),
  WHATSAPP_VERIFY_TOKEN: z.string().trim().default(""),
  WHATSAPP_APP_SECRET: z.string().trim().default(""),
  WHATSAPP_API_VERSION: z.string().trim().default("v21.0"),
  WHATSAPP_WEB_AUTH_PATH: z.string().trim().default("./data/whatsapp-web"),
  WHATSAPP_TARGETS: z.string().default(""),
  TEAMS_ENABLED: boolDefault(false),
  TEAMS_APP_ID: z.string().trim().default(""),
  TEAMS_APP_PASSWORD: z.string().trim().default(""),
  TEAMS_TENANT_ID: z.string().trim().default(""),
  TEAMS_SERVICE_URL: z.string().trim().default("https://smba.trafficmanager.net/teams"),
  TEAMS_TARGETS: z.string().default(""),
  DISCORD_ENABLED: boolDefault(false),
  DISCORD_BOT_TOKEN: z.string().trim().default(""),
  DISCORD_TARGETS: z.string().default(""),
  // E2：LINE 官方 Messaging API（`line.mode = "official"` 時才會用到）。
  LINE_OFFICIAL_CHANNEL_ACCESS_TOKEN: z.string().trim().default(""),
  LINE_OFFICIAL_CHANNEL_SECRET: z.string().trim().default(""),
  // 對外 webhook 網址；設定後啟動時自動註冊（PUT /v2/bot/channel/webhook/endpoint）。
  LINE_OFFICIAL_WEBHOOK_URL: z.string().trim().default(""),
  LINE_OFFICIAL_TARGETS: z.string().default(""),
  // 本機媒體要變成 LINE 可抓取的連結（LINE 只收 HTTPS URL），需知道本服務的對外網址。
  MEDIA_PUBLIC_URL: z.string().trim().default(""),
  HEALTH_CHECK_INTERVAL_SEC: z.coerce.number().int().positive().default(60),
  // C2：告警通道（Email 之外的 webhook fan-out）與 dead-man ping。
  ALERT_WEBHOOK_URLS: z.string().default(""),
  ALERT_DEADMAN_URL: z.string().trim().default(""),
  // 死信筆數超過此值即告警（0 = 關閉）。
  ALERT_DEADLETTER_THRESHOLD: z.coerce.number().int().min(0).default(10),
  // 同一事由的告警最短重發間隔（分鐘）。
  ALERT_RESEND_MINUTES: z.coerce.number().int().positive().default(30),
  // 每日營運摘要（走 email／webhook 告警通道）。
  DIGEST_ENABLED: boolDefault(false),
  DIGEST_AT: z
    .string()
    .trim()
    .regex(/^([01]?\d|2[0-3])[:：][0-5]\d$/)
    .default("08:00"),
  DIGEST_INCLUDE_LLM: boolDefault(true),
  LOG_LIMIT: z.coerce.number().int().positive().default(200),
  LOG_FILE: z.string().default("./logs/app.log"),
  LOG_LEVEL: z.enum(["debug", "info", "warn", "error"]).default("info"),
  LOG_MAX_BYTES: z.coerce.number().int().positive().default(5242880),
  LOG_MAX_FILES: z.coerce.number().int().min(1).default(5),
  MESSAGES_PATH: z.string().default("./data/messages.jsonl"),
  MESSAGES_PERSIST: boolDefault(false),
  MESSAGES_RETENTION_DAYS: z.coerce.number().int().min(0).default(30),
  UPLOADS_RETENTION_DAYS: z.coerce.number().int().min(0).default(30),
  UPLOADS_MAX_MB: z.coerce.number().int().min(0).default(2048),
  /** P0-2：單一對話每日 LLM token 上限（0＝不限；防 runaway 燒額度）。 */
  LLM_BUDGET_TOKENS_PER_CHAT_DAY: z.coerce.number().int().min(0).default(500000),
  /** P0-2：單一對話每日 LLM 花費上限 USD（0＝不限；無定價模型不計入）。 */
  LLM_BUDGET_USD_PER_CHAT_DAY: z.coerce.number().min(0).default(5),
  /** P1-2：出站白名單（逗號分隔網域；空白＝不限制。強制模式才封鎖）。 */
  OUTBOUND_ALLOWLIST: z.string().default(""),
  /** P1-2：出站封鎖清單（逗號分隔網域；一律封鎖，含觀察模式）。 */
  OUTBOUND_BLOCKLIST: z.string().default(""),
  /** P1-2：白名單是否強制（false＝觀察模式：只記錄不擋，預設）。 */
  OUTBOUND_ENFORCE: boolDefault(false),
  /** P3 語音輸入：STT 供應商（none／openai／gemini／local）。 */
  STT_PROVIDER: z.enum(["none", "openai", "gemini", "local"]).default("none"),
  STT_API_KEY: z.string().trim().default(""),
  STT_BASE_URL: z.string().trim().default(""),
  STT_MODEL: z.string().trim().default(""),
  STT_LANGUAGE: z.string().trim().default(""),
  STT_LOCAL_BIN: z.string().trim().default(""),
  STT_TIMEOUT_MS: z.coerce.number().int().positive().default(60_000),
  /** P3 跨平台備援：備援順序（逗號分隔平台；空＝不備援）。 */
  FALLBACK_PLATFORMS: z.string().default(""),
  INBOUND_QUEUE_PATH: z.string().default("./data/inbound-queue.jsonl"),
  SCHEDULES_PATH: z.string().default("./data/schedules.json"),
  STATS_PATH: z.string().default("./data/stats.jsonl"),
  STATS_DAYS: z.coerce.number().int().min(1).default(14),
  // A6 / NEXT3：統一儲存層。sqlite（Node ≥22.13 內建）可查詢、可保留政策；jsonl 為相容/測試模式。
  STORAGE_KIND: z.enum(["sqlite", "jsonl"]).default("sqlite"),
  DB_PATH: z.string().default("./data/imweb.db"),
  DEADLETTER_PATH: z.string().default("./data/deadletter.jsonl"),
  UPLOADS_PATH: z.string().default("./data/uploads"),
  SKILLS_PATH: z.string().default("./data/skills"),
  CACHE_PATH: z.string().default("./data/cache"),
  MAX_BODY_MB: z.coerce.number().int().positive().default(25),
  IDEMPOTENCY_WINDOW_MS: z.coerce.number().int().positive().default(600000),
  ALLOW_OPEN_WEBHOOK: boolDefault(false),
  SEND_MAX_RETRIES: z.coerce.number().int().min(0).default(3),
  SEND_RETRY_BASE_MS: z.coerce.number().int().positive().default(500),
  SEND_MIN_INTERVAL_MS: z.coerce.number().int().nonnegative().default(200),
  RATE_LIMIT_WINDOW_MS: z.coerce.number().int().positive().default(60000),
  RATE_LIMIT_MAX: z.coerce.number().int().positive().default(60),
  REPLY_MAX_CHARS: z.coerce.number().int().nonnegative().default(4000),
  SMTP_HOST: z.string().default(""),
  SMTP_PORT: z.coerce.number().int().positive().default(587),
  SMTP_SECURE: boolDefault(false),
  SMTP_USER: z.string().default(""),
  SMTP_PASS: z.string().default(""),
  MAIL_FROM: z.string().default(""),
  MAIL_TO: z.string().default(""),
});

function parseList(value: string): string[] {
  return value
    .split(/[\n,]/)
    .map((item) => item.trim())
    .filter(Boolean);
}

function parseTargets(value: string): Record<string, string> {
  const targets: Record<string, string> = {};
  for (const pair of parseList(value)) {
    const index = pair.indexOf("=");
    if (index <= 0) continue;
    const name = pair.slice(0, index).trim();
    const mid = pair.slice(index + 1).trim();
    if (name && mid) targets[name] = mid;
  }
  return targets;
}

export interface SmtpConfig {
  host: string;
  port: number;
  secure: boolean;
  user: string;
  pass: string;
  from: string;
  to: string;
}

/** C2 告警設定：Email（smtp）之外的 fan-out 通道。 */
export interface AlertConfig {
  /** Slack／Discord／ntfy 等接收告警的 webhook URL（可多筆）。 */
  webhookUrls: string[];
  /** dead-man ping URL（外部 uptime 服務）；每輪監控打一次，程序掛掉就不會 ping。 */
  deadmanUrl: string;
  /** 死信筆數告警閾值；0 = 關閉。 */
  deadletterThreshold: number;
  /** 同一事由的告警最短重發間隔（分鐘）。 */
  resendMinutes: number;
}

/** 每日營運摘要（走告警的 email／webhook 通道送出）。 */
export interface DigestConfig {
  enabled: boolean;
  /** 每日寄送時間「HH:mm」（以設定時區解讀）。 */
  at: string;
  /** 是否附上 LLM 用量與費用估算。 */
  includeLlm: boolean;
}

export interface ForwardRule {
  id: string;
  enabled: boolean;
  match: "contains" | "regex" | "all";
  keyword: string;
  source: string;
  target: string;
  includeSender: boolean;
  prefix: string;
}

export type ApiScope = "read" | "send" | "admin";

export const API_SCOPES: ApiScope[] = ["read", "send", "admin"];

export interface ApiTokenEntry {
  name: string;
  token: string;
  scopes: ApiScope[];
}

export interface CommandConfig {
  enabled: boolean;
  prefix: string;
  allowFrom: string[];
}

export interface AssistantConfig {
  enabled: boolean;
  name: string;
}

export interface MessageTemplate {
  name: string;
  text: string;
}

export interface FlexTemplate {
  name: string;
  altText: string;
  contents: string;
}

export interface SkillConfig {
  id: string;
  enabled: boolean;
  trigger: string;
  /** 主觸發詞開關；false = 只靠別名觸發（預設 true；舊設定缺欄位視為開啟）。 */
  triggerEnabled?: boolean;
  /** 允許的使用者/對話 ID 清單；空陣列 = 所有人。 */
  allowedUsers: string[];
  /** 停用的內建別名（def.triggerAliases 的子集；空陣列 = 全部啟用）。 */
  disabledAliases?: string[];
  /** 內建別名的改字覆寫（key＝內建原文，value＝改後的字；後台只存差異，技能更新加新別名不受影響）。 */
  aliasText?: Record<string, string>;
  /**
   * 使用者自訂追加的別名。字串＝啟用中（舊格式相容）；物件可單獨開關。
   * 與觸發詞同等有效，也會列入衝突偵測。
   */
  extraAliases?: Array<string | { text: string; enabled: boolean }>;
  config: Record<string, string>;
}

/** 全域 LLM 設定；技能可覆寫個別欄位。 */
export interface GlobalLlmConfig {
  provider: string;
  baseUrl: string;
  apiKey: string;
  model: string;
  systemPrompt: string;
  temperature: number;
  maxTokens: number;
  timeoutMs: number;
}

export interface Config {
  port: number;
  settingsPath: string;
  allowedIps: string[];
  hmacSecret: string;
  hmacEnabled: boolean;
  hmacMaxSkewSec: number;
  hmacRequireNonce: boolean;
  webhookToken: string;
  webhookTokenEnabled: boolean;
  apiToken: string;
  apiTokenEnabled: boolean;
  apiTokens: ApiTokenEntry[];
  statusPublic: boolean;
  adminPrivateOnly: boolean;
  status: {
    user: string;
    pass: string;
  };
  authPath: string;
  language: import("./i18n.js").Lang;
  timezone: string;
  line: {
    /** 帳號模式擇一（仿 WhatsApp）：personal = selfbot，official = Messaging API。 */
    mode: "personal" | "official";
    device: Device;
    deviceName: string;
    modelName: string;
    storagePath: string;
    /** 官方模式專屬設定（personal 模式不使用）。 */
    official: {
      channelAccessToken: string;
      channelSecret: string;
      webhookUrl: string;
      targets: Record<string, string>;
    };
  };
  targets: Record<string, string>;
  telegram: {
    enabled: boolean;
    botToken: string;
    secretToken: string;
    webhookUrl: string;
    targets: Record<string, string>;
  };
  whatsapp: {
    enabled: boolean;
    mode: "cloud" | "web";
    phoneNumberId: string;
    accessToken: string;
    verifyToken: string;
    appSecret: string;
    apiVersion: string;
    webAuthPath: string;
    targets: Record<string, string>;
  };
  teams: {
    enabled: boolean;
    appId: string;
    appPassword: string;
    tenantId: string;
    serviceUrl: string;
    targets: Record<string, string>;
  };
  discord: {
    enabled: boolean;
    botToken: string;
    targets: Record<string, string>;
  };
  /** 本服務對外網址（https://…）；本機媒體轉公開連結時用。 */
  mediaPublicUrl: string;
  templates: MessageTemplate[];
  flexTemplates: FlexTemplate[];
  healthCheckIntervalSec: number;
  logLimit: number;
  logFile: string;
  logLevel: "debug" | "info" | "warn" | "error";
  logMaxBytes: number;
  logMaxFiles: number;
  messagesPath: string;
  messagesPersist: boolean;
  messagesRetentionDays: number;
  uploadsRetentionDays: number;
  uploadsMaxMb: number;
  llmBudgetTokensPerChatDay: number;
  llmBudgetUsdPerChatDay: number;
  outboundAllowlist: string[];
  outboundBlocklist: string[];
  outboundEnforce: boolean;
  sttProvider: "none" | "openai" | "gemini" | "local";
  sttApiKey: string;
  sttBaseUrl: string;
  sttModel: string;
  sttLanguage: string;
  sttLocalBin: string;
  sttTimeoutMs: number;
  fallbackPlatforms: string[];
  inboundQueuePath: string;
  schedulesPath: string;
  statsPath: string;
  storageKind: "sqlite" | "jsonl";
  dbPath: string;
  deadletterPath: string;
  statsDays: number;
  uploadsPath: string;
  skillsPath: string;
  cachePath: string;
  maxBodyMb: number;
  idempotencyWindowMs: number;
  allowOpenWebhook: boolean;
  send: {
    maxRetries: number;
    retryBaseMs: number;
    minIntervalMs: number;
  };
  rateLimit: {
    windowMs: number;
    max: number;
  };
  replyMaxChars: number;
  smtp: SmtpConfig;
  alert: AlertConfig;
  digest: DigestConfig;
  forward: ForwardRule[];
  commands: CommandConfig;
  assistant: AssistantConfig;
  skills: SkillConfig[];
  globalLlm: GlobalLlmConfig;
}

const rawEnv: Record<string, string | undefined> = {};
for (const [key, value] of Object.entries(process.env)) {
  if (value !== undefined && value !== "") rawEnv[key] = value;
}

const parsed = schema.safeParse(rawEnv);
if (!parsed.success) {
  const details = parsed.error.issues
    .map((issue) => `  - ${issue.path.join(".") || "(root)"}: ${issue.message}`)
    .join("\n");
  const hasDeviceIssue = parsed.error.issues.some((issue) => issue.path.join(".") === "LINE_DEVICE");
  const hint = hasDeviceIssue
    ? "\n提示：LINE_DEVICE 只能填裝置類型（DESKTOPWIN / ANDROID / IOS 等）；要自訂 LINE 顯示的名稱請用 LINE_DEVICE_NAME。"
    : "";
  throw new Error(`環境變數設定錯誤：\n${details}${hint}`);
}

const env = parsed.data;

export const config: Config = {
  port: env.PORT,
  settingsPath: env.SETTINGS_PATH,
  allowedIps: parseList(env.ALLOWED_IPS),
  hmacSecret: env.HMAC_SECRET,
  hmacEnabled: env.HMAC_ENABLED,
  hmacMaxSkewSec: env.HMAC_MAX_SKEW_SEC,
  hmacRequireNonce: env.HMAC_REQUIRE_NONCE,
  webhookToken: env.WEBHOOK_TOKEN,
  webhookTokenEnabled: env.WEBHOOK_TOKEN_ENABLED,
  apiToken: env.API_TOKEN,
  apiTokenEnabled: env.API_TOKEN_ENABLED,
  apiTokens: [],
  statusPublic: env.STATUS_PUBLIC,
  adminPrivateOnly: env.ADMIN_PRIVATE_ONLY,
  status: {
    user: env.STATUS_USER,
    pass: env.STATUS_PASS,
  },
  authPath: env.AUTH_PATH,
  language: env.LANGUAGE,
  timezone: env.TIMEZONE,
  line: {
    mode: env.LINE_MODE,
    device: env.LINE_DEVICE,
    deviceName: env.LINE_DEVICE_NAME,
    modelName: env.LINE_MODEL_NAME,
    storagePath: env.STORAGE_PATH,
    official: {
      channelAccessToken: env.LINE_OFFICIAL_CHANNEL_ACCESS_TOKEN,
      channelSecret: env.LINE_OFFICIAL_CHANNEL_SECRET,
      webhookUrl: env.LINE_OFFICIAL_WEBHOOK_URL,
      targets: parseTargets(env.LINE_OFFICIAL_TARGETS),
    },
  },
  targets: parseTargets(env.TARGETS),
  telegram: {
    enabled: env.TELEGRAM_ENABLED,
    botToken: env.TELEGRAM_BOT_TOKEN,
    secretToken: env.TELEGRAM_SECRET_TOKEN,
    webhookUrl: env.TELEGRAM_WEBHOOK_URL,
    targets: parseTargets(env.TELEGRAM_TARGETS),
  },
  whatsapp: {
    enabled: env.WHATSAPP_ENABLED,
    mode: env.WHATSAPP_MODE,
    phoneNumberId: env.WHATSAPP_PHONE_NUMBER_ID,
    accessToken: env.WHATSAPP_ACCESS_TOKEN,
    verifyToken: env.WHATSAPP_VERIFY_TOKEN,
    appSecret: env.WHATSAPP_APP_SECRET,
    apiVersion: env.WHATSAPP_API_VERSION,
    webAuthPath: env.WHATSAPP_WEB_AUTH_PATH,
    targets: parseTargets(env.WHATSAPP_TARGETS),
  },
  teams: {
    enabled: env.TEAMS_ENABLED,
    appId: env.TEAMS_APP_ID,
    appPassword: env.TEAMS_APP_PASSWORD,
    tenantId: env.TEAMS_TENANT_ID,
    serviceUrl: env.TEAMS_SERVICE_URL,
    targets: parseTargets(env.TEAMS_TARGETS),
  },
  discord: {
    enabled: env.DISCORD_ENABLED,
    botToken: env.DISCORD_BOT_TOKEN,
    targets: parseTargets(env.DISCORD_TARGETS),
  },
  mediaPublicUrl: env.MEDIA_PUBLIC_URL,
  templates: [],
  flexTemplates: [],
  healthCheckIntervalSec: env.HEALTH_CHECK_INTERVAL_SEC,
  logLimit: env.LOG_LIMIT,
  logFile: env.LOG_FILE,
  logLevel: env.LOG_LEVEL,
  logMaxBytes: env.LOG_MAX_BYTES,
  logMaxFiles: env.LOG_MAX_FILES,
  messagesPath: env.MESSAGES_PATH,
  messagesPersist: env.MESSAGES_PERSIST,
  messagesRetentionDays: env.MESSAGES_RETENTION_DAYS,
  uploadsRetentionDays: env.UPLOADS_RETENTION_DAYS,
  uploadsMaxMb: env.UPLOADS_MAX_MB,
  llmBudgetTokensPerChatDay: env.LLM_BUDGET_TOKENS_PER_CHAT_DAY,
  llmBudgetUsdPerChatDay: env.LLM_BUDGET_USD_PER_CHAT_DAY,
  outboundAllowlist: parseList(env.OUTBOUND_ALLOWLIST).map((s) => s.toLowerCase()),
  outboundBlocklist: parseList(env.OUTBOUND_BLOCKLIST).map((s) => s.toLowerCase()),
  outboundEnforce: env.OUTBOUND_ENFORCE,
  sttProvider: env.STT_PROVIDER,
  sttApiKey: env.STT_API_KEY,
  sttBaseUrl: env.STT_BASE_URL,
  sttModel: env.STT_MODEL,
  sttLanguage: env.STT_LANGUAGE,
  sttLocalBin: env.STT_LOCAL_BIN,
  sttTimeoutMs: env.STT_TIMEOUT_MS,
  fallbackPlatforms: parseList(env.FALLBACK_PLATFORMS).map((s) => s.toLowerCase()),
  inboundQueuePath: env.INBOUND_QUEUE_PATH,
  schedulesPath: env.SCHEDULES_PATH,
  statsPath: env.STATS_PATH,
  storageKind: env.STORAGE_KIND,
  dbPath: env.DB_PATH,
  deadletterPath: env.DEADLETTER_PATH,
  statsDays: env.STATS_DAYS,
  uploadsPath: env.UPLOADS_PATH,
  skillsPath: env.SKILLS_PATH,
  cachePath: env.CACHE_PATH,
  maxBodyMb: env.MAX_BODY_MB,
  idempotencyWindowMs: env.IDEMPOTENCY_WINDOW_MS,
  allowOpenWebhook: env.ALLOW_OPEN_WEBHOOK,
  send: {
    maxRetries: env.SEND_MAX_RETRIES,
    retryBaseMs: env.SEND_RETRY_BASE_MS,
    minIntervalMs: env.SEND_MIN_INTERVAL_MS,
  },
  rateLimit: {
    windowMs: env.RATE_LIMIT_WINDOW_MS,
    max: env.RATE_LIMIT_MAX,
  },
  replyMaxChars: env.REPLY_MAX_CHARS,
  smtp: {
    host: env.SMTP_HOST,
    port: env.SMTP_PORT,
    secure: env.SMTP_SECURE,
    user: env.SMTP_USER,
    pass: env.SMTP_PASS,
    from: env.MAIL_FROM,
    to: env.MAIL_TO,
  },
  alert: {
    webhookUrls: parseList(env.ALERT_WEBHOOK_URLS),
    deadmanUrl: env.ALERT_DEADMAN_URL,
    deadletterThreshold: env.ALERT_DEADLETTER_THRESHOLD,
    resendMinutes: env.ALERT_RESEND_MINUTES,
  },
  digest: {
    enabled: env.DIGEST_ENABLED,
    at: env.DIGEST_AT,
    includeLlm: env.DIGEST_INCLUDE_LLM,
  },
  forward: [],
  commands: {
    enabled: false,
    prefix: "!",
    allowFrom: [],
  },
  assistant: {
    enabled: false,
    name: "阿寶",
  },
  skills: [],
  globalLlm: {
    provider: "openai",
    baseUrl: "",
    apiKey: "",
    model: "",
    systemPrompt: "",
    temperature: 0.7,
    maxTokens: 2048,
    timeoutMs: 30000,
  },
};
