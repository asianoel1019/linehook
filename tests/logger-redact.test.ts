import { describe, it, beforeEach, afterEach } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { config } from "../src/config.js";
import { logger, backfillRecentLogs } from "../src/logger.js";
import { resetRedactCache, redactText } from "../src/redact.js";
import { nowIso } from "../src/time.js";

const SECRET = "super-secret-value-12345";
const saved = {
  logFile: config.logFile,
  logLevel: config.logLevel,
  apiToken: config.apiToken,
  hmacSecret: config.hmacSecret,
  globalLlm: { ...config.globalLlm },
};

let dir: string;

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), `logger-redact-${process.pid}-`));
  config.logFile = join(dir, "app.log");
  config.logLevel = "info";
  config.apiToken = SECRET;
  config.hmacSecret = "hmac-secret-value-999";
  config.globalLlm = { ...config.globalLlm, apiKey: "llm-key-value-888" };
  resetRedactCache();
});

afterEach(() => {
  config.logFile = saved.logFile;
  config.logLevel = saved.logLevel;
  config.apiToken = saved.apiToken;
  config.hmacSecret = saved.hmacSecret;
  config.globalLlm = { ...saved.globalLlm };
  resetRedactCache();
});

describe("secret 遮蔽（log 檔與回填）", () => {
  it("redactText 認得新補的 secret 來源", () => {
    assert.ok(!redactText(`key ${SECRET}`).includes(SECRET));
    assert.ok(!redactText(`key ${config.hmacSecret}`).includes(config.hmacSecret));
    assert.ok(!redactText(`key ${config.globalLlm.apiKey}`).includes(config.globalLlm.apiKey));
  });

  it("console／log 檔與 getRecent 都不留原文", async () => {
    logger.info("測試", { token: SECRET, note: "ok" });
    // logger 用非同步 appendFile，等它落檔再讀。
    await new Promise((resolve) => setTimeout(resolve, 100));
    const file = readFileSync(config.logFile, "utf8");
    assert.ok(!file.includes(SECRET), "log 檔不該有原文 secret");
    const recent = logger.getRecent().at(-1)!;
    assert.ok(!JSON.stringify(recent).includes(SECRET), "getRecent 不該有原文 secret");
    assert.match(file, /\*\*\*\*/);
  });

  it("從檔回填也遮蔽（舊版留下的原文不會撿回記憶體）", () => {
    // 模擬舊版寫入的原文行（今天日期前綴才會被回填讀到）。
    const today = nowIso().slice(0, 10);
    writeFileSync(config.logFile, `[${today}T00:00:00.000Z] INFO legacy token ${SECRET}\n`, "utf8");
    const n = backfillRecentLogs();
    assert.equal(n, 1);
    assert.ok(!JSON.stringify(logger.getRecent()).includes(SECRET));
  });
});
