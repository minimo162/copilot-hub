import { test } from "node:test";
import assert from "node:assert/strict";
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { parseHTML } from "linkedom";
import { Markdown } from "../apps/web/src/ui/common/Markdown.tsx";
import { domToMarkdown } from "../apps/server/src/roles/output.ts";
import { diffCounts, diffRows } from "../apps/web/src/lib/diff.ts";
import { evidenceWorkers, remarkEvidence, splitEvidence } from "../apps/web/src/lib/evidence.ts";
import { formatBytes, formatDependsOn, formatElapsed, formatIdRange, formatRelative } from "../apps/web/src/lib/format.ts";
import { describeReason, reasonCode } from "../apps/web/src/lib/labels.ts";
import { categoryCounts, filterLedger, ledgerRows } from "../apps/web/src/lib/memory.ts";
import { formatRoute, parseRoute, tokenFromHash } from "../apps/web/src/lib/route.ts";
import { parseDraft } from "../apps/web/src/lib/draft.ts";

test("表の縦棒と直前のバックスラッシュを通常セル・コードともに往復できる", () => {
  const render = (text: string) => parseHTML(renderToStaticMarkup(createElement(Markdown, { text }))).document;
  for (let count = 0; count <= 8; count++) {
    const value = "A" + "\\".repeat(count) + "|B";
    const input = "<table><tr><th>普通</th><th>コード</th><th>隣</th></tr>" +
      `<tr><td>${value}</td><td><strong><code>${value}</code></strong></td><td>120</td></tr></table>`;
    const doc = render(domToMarkdown(input));
    assert.deepEqual(Array.from(doc.querySelectorAll("td"), td => td.textContent), [value, value, "120"]);
    assert.equal(doc.querySelector("td strong code")?.textContent, value);
  }
  const outside = "a\\\\|b";
  const raw = "`" + outside + "`\n\n| A | B |\n| --- | --- |\n| `x\\|y` | `C:\\\\dir` |";
  assert.deepEqual(Array.from(render(raw).querySelectorAll("code"), el => el.textContent), [outside, "x|y", "C:\\\\dir"]);
});

test("formatElapsed: 分秒・時間", () => {
  assert.equal(formatElapsed(0), "0分00秒");
  assert.equal(formatElapsed(38_000), "0分38秒");
  assert.equal(formatElapsed(72_400), "1分12秒");
  assert.equal(formatElapsed(168_000), "2分48秒");
  assert.equal(formatElapsed(3_723_000), "1時間02分");
  assert.equal(formatElapsed(-1), "—");
});

test("formatBytes: 1024 基準", () => {
  assert.equal(formatBytes(0), "0 B");
  assert.equal(formatBytes(512), "512 B");
  assert.equal(formatBytes(48 * 1024), "48 KB");
  assert.equal(formatBytes(1.2 * 1024 * 1024), "1.2 MB");
  assert.equal(formatBytes(50 * 1024 * 1024), "50 MB");
});

test("formatRelative", () => {
  const now = 10_000_000;
  assert.equal(formatRelative(now - 10_000, now), "たった今");
  assert.equal(formatRelative(now - 120_000, now), "2分前");
  assert.equal(formatRelative(now - 3 * 3_600_000, now), "3時間前");
});

test("formatIdRange / formatDependsOn", () => {
  assert.equal(formatIdRange(["T1", "T2", "T3"]), "T1〜T3");
  assert.equal(formatIdRange(["T3", "T1", "T2"]), "T1〜T3");
  assert.equal(formatIdRange(["T1", "T2"]), "T1・T2");
  assert.equal(formatIdRange(["T1", "T3", "T4", "T5"]), "T1・T3〜T5");
  assert.equal(formatIdRange(["W1", "W2", "W3"]), "W1〜W3");
  assert.equal(formatIdRange(["T1", "x"]), "T1・x");
  assert.equal(formatDependsOn([]), "");
  assert.equal(formatDependsOn(["T1", "T2", "T3"]), "T1〜T3 完了後");
});

test("[W1] タグ変換：分割と前の空白詰め", () => {
  assert.deepEqual(splitEvidence("見積は B 社で内定 [W1][W2]"), ["見積は B 社で内定", { worker: "W1" }, { worker: "W2" }]);
  assert.deepEqual(splitEvidence("前[W3]後"), ["前", { worker: "W3" }, "後"]);
  assert.deepEqual(splitEvidence("タグなし"), ["タグなし"]);
  assert.deepEqual(splitEvidence("[W0] と [X1] は対象外"), ["[W0] と [X1] は対象外"]);
  assert.deepEqual(evidenceWorkers("[W2] a [W1] b [W2]"), ["W2", "W1"]);
});

test("remarkEvidence：text ノードを evidence ノードへ、コードは対象外", () => {
  const tree = {
    type: "root",
    children: [
      { type: "paragraph", children: [{ type: "text", value: "結論 [W1]" }] },
      { type: "code", value: "[W2]" },
      { type: "paragraph", children: [{ type: "inlineCode", value: "[W3]" }] },
    ],
  };
  remarkEvidence()(tree);
  const p = tree.children[0] as unknown as { children: { type: string; value?: string; data?: { hName: string } }[] };
  assert.equal(p.children.length, 2);
  assert.equal(p.children[0].value, "結論");
  assert.equal(p.children[1].type, "evidence");
  assert.equal(p.children[1].data?.hName, "span");
  assert.equal((tree.children[1] as { value: string }).value, "[W2]");
  const ic = tree.children[2] as unknown as { children: { type: string }[] };
  assert.equal(ic.children[0].type, "inlineCode");
});

test("reason コードの解釈", () => {
  assert.equal(reasonCode("ATTACH_FAILED: x.pdf"), "ATTACH_FAILED");
  assert.equal(reasonCode("ふつうの文"), "");
  const d = describeReason("ATTACH_FAILED: 見積比較.xlsx");
  assert.equal(d.code, "ATTACH_FAILED");
  assert.ok(d.text.includes("見積比較.xlsx"));
  assert.equal(describeReason("UNKNOWN_CODE_X").text, "原因の詳細はありません。");
});

test("行 diff の畳み込み", () => {
  const parts = [
    { value: "a\nb\nc\nd\n", added: false, removed: false, count: 4 },
    { value: "新1\n新2\n", added: true, removed: false, count: 2 },
    { value: "e\nf\ng\n", added: false, removed: false, count: 3 },
  ];
  assert.deepEqual(diffRows(parts, 1), [
    { kind: "gap", count: 3 },
    { kind: "ctx", text: "d" },
    { kind: "add", text: "新1" },
    { kind: "add", text: "新2" },
    { kind: "ctx", text: "e" },
    { kind: "gap", count: 2 },
  ]);
  assert.deepEqual(diffCounts(parts), { added: 2, removed: 0 });
  assert.deepEqual(diffRows([{ value: "x\n", added: false, removed: false, count: 1 }]), []);
});

test("記憶の台帳：非準拠行を保持し、分類と検索で絞り込む", () => {
  const text = "# CONTEXT\n\n## 進行中\n- 2026-12-04 【案件】提案書\n- 2026-12-02 【状況】定例\n\n## メモ\n日付なしの行";
  const rows = ledgerRows(text, [
    { line: 4, date: "2026-12-04", category: "案件", text: "提案書" },
    { line: 5, date: "2026-12-02", category: "状況", text: "定例" },
  ]);
  assert.deepEqual(
    rows.map((r) => r.kind),
    ["heading", "heading", "entry", "entry", "heading", "plain"],
  );
  assert.deepEqual(categoryCounts(rows), [
    { category: "案件", count: 1 },
    { category: "状況", count: 1 },
  ]);
  const f = filterLedger(rows, { category: "状況", query: "" });
  assert.deepEqual(f.map((r) => (r.kind === "heading" ? `#${r.text}` : r.text)), ["#進行中", "定例"]);
  const q = filterLedger(rows, { category: null, query: "日付なし" });
  assert.deepEqual(q.map((r) => r.kind), ["heading", "plain"]);
});

test("ハッシュルーティングとトークン", () => {
  assert.deepEqual(parseRoute("#/t/abc"), { view: "chat", threadId: "abc" });
  assert.deepEqual(parseRoute("#/memory"), { view: "memory" });
  assert.deepEqual(parseRoute("#/settings"), { view: "settings" });
  assert.deepEqual(parseRoute(""), { view: "chat", threadId: null });
  assert.deepEqual(parseRoute("#token=xyz"), { view: "chat", threadId: null });
  assert.equal(formatRoute({ view: "chat", threadId: "a b" }), "#/t/a%20b");
  assert.deepEqual(parseRoute(formatRoute({ view: "chat", threadId: "a b" })), { view: "chat", threadId: "a b" });
  assert.equal(tokenFromHash("#token=xyz"), "xyz");
  assert.equal(tokenFromHash("#/t/abc"), null);
});

test("下書きの読み戻しは壊れた値に強い", () => {
  assert.deepEqual(parseDraft(null).text, "");
  assert.deepEqual(parseDraft("{壊れ").attachmentIds, []);
  const d = parseDraft(JSON.stringify({ text: "本文", attachmentIds: ["a", 1], concurrency: 9, modelPreference: "opus" }));
  assert.equal(d.text, "本文");
  assert.deepEqual(d.attachmentIds, ["a"]);
  assert.equal(d.concurrency, null);
  assert.equal(d.modelPreference, "opus");
});

test("理由コード・記録コードの表示ラベルは契約の定数を網羅する", async () => {
  const { NOTE_CODES, TURN_REASONS } = await import("@hub/contracts");
  const { NOTE_LABELS, REASON_TEXT, NEUTRAL_REASONS } = await import("../apps/web/src/lib/labels.ts");
  for (const code of TURN_REASONS) {
    assert.ok(REASON_TEXT[code].length > 0, code);
    // reason は「CODE」または「CODE: 詳細」
    assert.equal(describeReason(code).code, code);
    assert.equal(describeReason(`${code}: 詳細`).code, code);
    assert.ok(describeReason(`${code}: 詳細`).text.includes("詳細"));
  }
  assert.deepEqual(Object.keys(REASON_TEXT).sort(), [...TURN_REASONS].sort());
  for (const code of NOTE_CODES) assert.ok(NOTE_LABELS[code].text.length > 0, code);
  assert.deepEqual(Object.keys(NOTE_LABELS).sort(), [...NOTE_CODES].sort());
  assert.ok(NEUTRAL_REASONS.has("MANUAL"));
  assert.equal(describeReason("DUPLICATE_TABS").text, "専用 Edge の Copilot タブを 1 枚にしてください。");
});

test("記憶の準拠行は日付・分類・本文に分解、非準拠行は null", async () => {
  const { splitMemoryLine } = await import("../apps/web/src/lib/diff.ts");
  assert.deepEqual(splitMemoryLine("- 2026-12-06 【決定】見積は B 社で内定"), { date: "2026-12-06", category: "決定", text: "見積は B 社で内定" });
  assert.equal(splitMemoryLine("# CONTEXT"), null);
  assert.equal(splitMemoryLine("- メモ（日付なし）"), null);
});

test("表セルの長さ判定（短いセルは折り返さない）", async () => {
  const { textOf, SHORT_CELL } = await import("../apps/web/src/ui/common/Markdown.tsx");
  assert.equal(textOf(["12/10", 3, null, false]), "12/103");
  assert.ok("12/10".length <= SHORT_CELL);
  assert.ok("提案書の金額を B 社の最新額に修正".length > SHORT_CELL);
});

test("サイドバーの状態印：未終了 run だけ（一覧の activeStatus と SSE の最新を合成）", async () => {
  const { threadStatusOf } = await import("../apps/web/src/runtime/store.ts");
  assert.equal(threadStatusOf({ a: "done" }), undefined);
  assert.equal(threadStatusOf(undefined, "queued"), "queued");
  assert.equal(threadStatusOf({ a: "running", b: "queued" }), "running");
  assert.equal(threadStatusOf({ a: "waiting_user" }, "running"), "waiting_user");
});
