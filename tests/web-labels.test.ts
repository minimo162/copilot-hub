import { test } from "node:test";
import assert from "node:assert/strict";
import { readdirSync, readFileSync, statSync } from "node:fs";
import { join, resolve } from "node:path";
import { API_ERROR_TEXT, REASON_TEXT, apiErrorText, hasErrorText, splitErrorCode } from "../apps/web/src/lib/labels.ts";

const serverSrc = resolve(import.meta.dirname, "../apps/server/src");

function walk(dir: string): string[] {
  return readdirSync(dir).flatMap((n) => {
    const p = join(dir, n);
    return statSync(p).isDirectory() ? walk(p) : p.endsWith(".ts") ? [p] : [];
  });
}

/** `new Fault(` の第 1 引数（最上位の , か ) まで）に現れる大文字の文字列リテラルと、`faultCode: "…"` を集める */
function serverCodes(): Map<string, string> {
  const out = new Map<string, string>();
  for (const file of walk(serverSrc)) {
    const src = readFileSync(file, "utf8");
    for (let i = src.indexOf("new Fault("); i >= 0; i = src.indexOf("new Fault(", i + 1)) {
      let depth = 0;
      let j = i + "new Fault(".length;
      for (; j < src.length; j++) {
        const c = src[j];
        if (c === "(" || c === "[" || c === "{") depth++;
        else if (c === ")" || c === "]" || c === "}") {
          if (depth === 0) break;
          depth--;
        } else if (c === "," && depth === 0) break;
      }
      const arg = src.slice(i + "new Fault(".length, j);
      for (const lit of arg.matchAll(/["'`]([A-Z][A-Z0-9_]{2,})["'`]/g)) out.set(lit[1], file);
      // `SP_${status}` のような動的なコードは接頭辞で代表させる
      if (/`SP_\$\{/.test(arg)) out.set("SP_500", file);
    }
    for (const lit of src.matchAll(/faultCode:\s*["']([A-Z][A-Z0-9_]{2,})["']/g)) out.set(lit[1], file);
  }
  return out;
}

test("サーバーが返しうるエラーコード ⊆ UI の説明表（追加漏れを落とす）", () => {
  const codes = serverCodes();
  assert.ok(codes.size > 40, `コードの走査が少なすぎます（${codes.size} 件）`);
  const missing = [...codes].filter(([code]) => !hasErrorText(code)).map(([code, file]) => `${code}（${file}）`);
  assert.deepEqual(missing, [], `UI に説明の無いコード：${missing.join("、")}`);
});

test("名指しされたコードには日本語の説明がある（何が起きたか＋次の操作）", () => {
  for (const code of [
    "QUEUE_BUSY",
    "USE_SEPARATE_DATA_DIRECTORY",
    "BASE_CHANGED",
    "SYNC_BUSY",
    "SYNC_NOT_CONFIGURED",
    "SETUP_REQUIRED",
    "ATTACHMENT_IN_USE",
    "INVALID_INPUT",
    "BODY_TOO_LARGE",
    "CDP_OFFLINE",
    "CDP_PROFILE_MISMATCH",
    "AUTH_REQUIRED",
    "ACCOUNT_MISMATCH",
    "SP_404",
    "SP_FORBIDDEN",
    "RETRY_AFTER",
    "PROPOSAL_CLOSED",
    "THREAD_BUSY",
    "RUN_QUEUE_FULL",
    "KEY_REUSED",
    "TEXT_REQUIRED",
    "PROMPT_TOO_LONG",
    "DUPLICATE_FILENAME",
  ]) {
    const text = apiErrorText(code);
    assert.ok(code in API_ERROR_TEXT || code in REASON_TEXT, code);
    assert.ok(/[ぁ-んァ-ヶ一-龠]/.test(text), `${code} が日本語でない`);
    assert.ok(!text.includes(code), `${code} の説明に生のコードが混ざっている`);
  }
});

test("未登録のコードは汎用文＋等幅のコード（生の英語を本文にしない）", () => {
  const text = apiErrorText("SOMETHING_NEW");
  assert.ok(text.startsWith("処理を完了できませんでした"));
  assert.deepEqual(splitErrorCode(text), { text: text.replace("（SOMETHING_NEW）", ""), code: "SOMETHING_NEW" });
  assert.ok(apiErrorText("SP_503").includes("HTTP 503"));
  assert.equal(splitErrorCode("ふつうの文").code, "");
});
