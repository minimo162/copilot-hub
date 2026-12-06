import { test } from "node:test";
import assert from "node:assert/strict";
import { readdirSync, readFileSync, statSync } from "node:fs";
import { join, resolve } from "node:path";
import { DRIVER_STATES } from "@hub/contracts";
import { API_ERROR_TEXT, DRIVER_LABELS, REASON_TEXT, accountStatus, apiErrorText, driverLabel, hasErrorText, splitErrorCode } from "../apps/web/src/lib/labels.ts";
import { ACCOUNT_KIND_LABELS, PERSONAL_COPILOT_URL, accountFieldCopy, syncSetupNote } from "../apps/web/src/lib/settings.ts";
import { edgeStateForSync, fieldErrors } from "../apps/web/src/ui/settings/SettingsView.tsx";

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

test("個人モード：上部の接続・アカウント表示に「職場」前提の文言を出さない", () => {
  for (const state of [...DRIVER_STATES, null]) {
    for (const account of ["", "user@example.invalid"]) {
      const a = accountStatus("personal", account, state);
      assert.ok(!a.text.includes("職場"), `${String(state)}/${account}: ${a.text}`);
    }
    if (state) assert.ok(!driverLabel(state, "personal").text.includes("職場"), state);
    // SharePoint 節の専用 Edge の状態：個人モードでは「職場モード」も「職場アカウントにサインイン」も出さない
    assert.ok(!edgeStateForSync(state, "personal").text.includes("職場"), `${String(state)}: ${edgeStateForSync(state, "personal").text}`);
  }
  assert.deepEqual(accountStatus("personal", "", "ready"), { text: "個人アカウント", tone: "idle" });
  assert.equal(accountStatus("personal", "user@example.invalid", "ready").text, "個人アカウント確認済み");
  assert.equal(accountStatus("personal", "", "account_mismatch").tone, "warn");
});

test("職場（M365）：上部の表示は v1.0.0 と同じ", () => {
  assert.deepEqual(accountStatus("work", "", "offline"), { text: "職場アカウント未設定", tone: "idle" });
  assert.deepEqual(accountStatus("work", "a@example.invalid", "offline"), { text: "職場アカウント設定済み", tone: "ok" });
  assert.deepEqual(accountStatus("work", "a@example.invalid", "busy"), { text: "職場アカウント確認済み", tone: "ok" });
  assert.deepEqual(accountStatus("work", "a@example.invalid", "account_mismatch"), { text: "職場アカウントが不一致", tone: "warn" });
  for (const state of DRIVER_STATES) assert.deepEqual(driverLabel(state, "work"), DRIVER_LABELS[state]);
  assert.equal(edgeStateForSync("work_mode_required").text, "接続中（Copilot は「職場」モードへの切り替えが必要）");
});

test("設定：アカウント種別の検証と、個人モードの案内", () => {
  // 個人モードではアカウントが空でもエラーにしない（サーバーの settingsPatchSchema と同じ判定）
  assert.deepEqual(fieldErrors({ accountKind: "personal", account: "" }), {});
  assert.deepEqual(fieldErrors({ accountKind: "work" }), {});
  assert.ok(fieldErrors({ accountKind: "school" as never }).accountKind);
  // 案内する個人用 URL はサーバーが受理する値
  assert.deepEqual(fieldErrors({ copilotUrl: PERSONAL_COPILOT_URL }), {});
  assert.equal(accountFieldCopy("work").label, "職場アカウント");
  assert.equal(accountFieldCopy("work").hint, "専用 Edge のサインイン先と照合します。");
  assert.ok(accountFieldCopy("personal").label.includes("任意"));
  assert.ok(!accountFieldCopy("personal").label.includes("職場"));
  assert.deepEqual(Object.keys(ACCOUNT_KIND_LABELS), ["work", "personal"]);
});

test("個人モード：SharePoint 節の案内は、保存済みの項目をもう一度保存させず、足りない項目だけを出す", () => {
  const site = "https://（会社のSharePoint）/sites/（チーム名）";
  // サイト URL は保存済み・アカウントが空：「サイト URL と一緒に保存」と言わない。不足はアカウントだけ
  const needAccount = syncSetupNote("personal", "", site, false) ?? "";
  assert.ok(!needAccount.includes("一緒に保存"), needAccount);
  assert.ok(!/サイト URL\s*(と|を)[^。]*保存してから/.test(needAccount), needAccount);
  assert.ok(needAccount.includes("職場アカウント"), needAccount);
  // アカウントは保存済み・サイト URL が空：アカウントを保存させない
  const needSite = syncSetupNote("personal", "me@example.invalid", "", false) ?? "";
  assert.ok(needSite.includes("サイト URL を保存"), needSite);
  assert.ok(!needSite.includes("一緒に保存"), needSite);
  // 両方空・両方そろっている
  assert.ok((syncSetupNote("personal", "", "", false) ?? "").includes("サイト URL"));
  assert.equal(syncSetupNote("personal", "a@example.invalid", site, false), null);
  assert.equal(syncSetupNote("personal", "a@example.invalid", site, true), "先に変更を保存してください。");
  // 職場（M365）は v1.0.0 と同じ文言
  assert.equal(syncSetupNote("work", "", site, false), "職場アカウントを保存すると、専用 Edge を開いてフォルダーを初期化できます。");
  assert.equal(
    syncSetupNote("work", "", "", false),
    "同期する場合は、上の「職場アカウント」とサイト URL を保存してから、専用 Edge を開いてサインイン → フォルダーを初期化 の順に進めます。",
  );
});

test("個人モード：SharePoint 未使用でサインインが要るとき「職場アカウントにサインイン」と案内しない", () => {
  const personal = edgeStateForSync("signin_required", "personal");
  assert.equal(personal.tone, "warn");
  assert.ok(personal.text.startsWith("サインインが必要"));
  assert.ok(!personal.text.includes("職場"), personal.text);
  // 職場（M365）は従来どおり
  assert.equal(edgeStateForSync("signin_required", "work").text, "サインインが必要（専用 Edge で職場アカウントにサインイン）");
});

test("画面のエラー表示は API エラーのコードを説明文に通す（e.message を直接出さない）", () => {
  const uiDir = resolve(import.meta.dirname, "../apps/web/src/ui");
  const files = (function walkUi(dir: string): string[] {
    return readdirSync(dir).flatMap((n) => {
      const p = join(dir, n);
      return statSync(p).isDirectory() ? walkUi(p) : /\.tsx?$/.test(p) ? [p] : [];
    });
  })(uiDir);
  const offenders: string[] = [];
  for (const file of files) {
    if (file.endsWith(join("common", "errors.ts"))) continue;
    const src = readFileSync(file, "utf8");
    // 例外をそのまま文字にする書き方（HubApiError のコード・英語メッセージがそのまま出る）
    if (/\be\.message\b|String\(e\)/.test(src)) offenders.push(file);
  }
  assert.deepEqual(offenders, [], `errorText（ui/common/errors.ts）を通していない：${offenders.join("、")}`);
});
