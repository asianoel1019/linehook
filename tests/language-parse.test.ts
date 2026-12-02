import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { detectLanguages } from "../src/skills/translate/index.js";
import { findCoinStrict, resolveCoin, formatCryptoReply } from "../src/skills/crypto/index.js";

describe("翻譯語言解析（按文字位置）", () => {
  it("把英文翻成中文 → to 是中文、from 是英文", () => {
    const r = detectLanguages("把 英文 中文 你好");
    assert.equal(r.to, "zh-TW");
    assert.equal(r.from, "en");
    assert.equal(r.rest, "把 你好");
  });

  it("反過來「把中文翻成英文」→ to 是英文", () => {
    const r = detectLanguages("把 中文 英文 你好");
    assert.equal(r.to, "en");
    assert.equal(r.from, "zh-TW");
  });

  it("單一語言詞（翻成英文 你好）→ to 是英文、無 from", () => {
    const r = detectLanguages("英文 你好");
    assert.equal(r.to, "en");
    assert.equal(r.from, "");
    assert.equal(r.rest, "你好");
  });

  it("ASCII 短碼不誤傷單字（friend 不算 en）", () => {
    const r = detectLanguages("friend hello");
    assert.equal(r.to, "");
    assert.equal(r.rest, "friend hello");
  });

  it("簡體中文不被中文拆掉", () => {
    const r = detectLanguages("簡體中文 你好");
    assert.equal(r.to, "zh-CN");
    assert.equal(r.rest, "你好");
  });
});

describe("加密幣解析（按文字位置）", () => {
  it("以太幣跟比特幣比 → 取以太幣（舊碼取比特幣）", () => {
    assert.equal(findCoinStrict("以太幣跟比特幣比")?.key, "以太幣");
    assert.equal(resolveCoin("以太幣跟比特幣比").id, "ethereum");
  });

  it("ETH 跟比特幣 → 取 eth（舊碼取比特幣）", () => {
    assert.equal(findCoinStrict("eth 跟比特幣")?.key, "eth");
  });

  it("反過來「比特幣跟以太幣」→ 取比特幣", () => {
    assert.equal(findCoinStrict("比特幣跟以太幣")?.key, "比特幣");
  });

  it("單一幣別照舊", () => {
    assert.equal(findCoinStrict("2 eth 多少台幣")?.key, "eth");
    assert.equal(findCoinStrict("隨便打") , null);
  });

  it("明確目標幣別放在回覆最前面（美金 vs 台幣不同）", () => {
    const p = { twd: 100000, usd: 3000, twd_24h_change: 1, usd_24h_change: 1 };
    const twd = formatCryptoReply("以太幣", p, 2, "TWD");
    const usd = formatCryptoReply("以太幣", p, 2, "USD");
    assert.ok(twd.indexOf("NT$") < twd.indexOf("US$"));
    assert.ok(usd.indexOf("US$") < usd.indexOf("NT$"));
    assert.notEqual(twd, usd);
  });
});
