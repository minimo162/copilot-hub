import { test } from "node:test";
import assert from "node:assert/strict";
import type { Msg, RunView } from "@hub/contracts";
import { mergeThreadParts, singleFlight, threadStatusOf, upsertRun } from "../apps/web/src/lib/merge.ts";
import { syncSetupMissing } from "../apps/web/src/lib/memory.ts";

const r = (id: string, version: number, status: RunView["status"] = "running") => ({ id, version, status }) as RunView;
const m = (id: string, revision: number, text = "") => ({ id, revision, text }) as Msg;

test("mergeThreadParts：遅れて届いたスナップショットは SSE の新しい run・メッセージを巻き戻さない", () => {
  const prev = { runs: [r("a", 5, "needs_attention"), r("b", 1, "queued")], messages: [m("x", 3, "新")], proposals: [] };
  const snap = { runs: [r("a", 4, "running")], messages: [m("x", 2, "古"), m("y", 1)], proposals: [] };
  const out = mergeThreadParts(prev, snap);
  assert.equal(out.runs.find((x) => x.id === "a")?.version, 5);
  assert.equal(out.runs.find((x) => x.id === "a")?.status, "needs_attention");
  // スナップショット取得後に SSE で届いた run も残す
  assert.ok(out.runs.some((x) => x.id === "b"));
  assert.equal(out.messages.find((x) => x.id === "x")?.text, "新");
  assert.ok(out.messages.some((x) => x.id === "y"));
  // スナップショットの方が新しければ置き換える
  const newer = mergeThreadParts(prev, { runs: [r("a", 9, "done")], messages: [m("x", 7, "最新")], proposals: [] });
  assert.equal(newer.runs.find((x) => x.id === "a")?.status, "done");
  assert.equal(newer.messages.find((x) => x.id === "x")?.text, "最新");
});

test("upsertRun：古い version では置き換えない", () => {
  assert.equal(upsertRun([r("a", 3)], r("a", 2))[0].version, 3);
  assert.equal(upsertRun([r("a", 3)], r("a", 4))[0].version, 4);
});

test("threadStatusOf：要対応→再開で印が変わる（一覧の古い activeStatus は store が捨てる）", () => {
  assert.equal(threadStatusOf({ a: "needs_attention" }), "needs_attention");
  // 再開して running になった：古い一覧値を捨てた（null）状態では running
  assert.equal(threadStatusOf({ a: "running" }, null), "running");
  assert.equal(threadStatusOf({ a: "done" }, null), undefined);
});

test("singleFlight：作成中の 2 回目以降は同じ Promise を共有する（POST /threads を二重に出さない）", async () => {
  let calls = 0;
  let release: (v: string) => void = () => undefined;
  const once = singleFlight(() => {
    calls++;
    return new Promise<string>((ok) => {
      release = ok;
    });
  });
  const p1 = once();
  const p2 = once();
  assert.equal(p1, p2);
  release("t1");
  assert.deepEqual(await Promise.all([p1, p2]), ["t1", "t1"]);
  assert.equal(calls, 1);
  // 完了後は新しく作れる
  const p3 = once();
  release("t2");
  assert.equal(await p3, "t2");
  assert.equal(calls, 2);
});

test("syncSetupMissing：SharePoint は職場アカウントとサイト URL の両方が要る", () => {
  assert.deepEqual(syncSetupMissing("", "https://x"), ["職場アカウント"]);
  assert.deepEqual(syncSetupMissing("a", ""), ["サイト URL"]);
  assert.deepEqual(syncSetupMissing(" ", " "), ["職場アカウント", "サイト URL"]);
  assert.deepEqual(syncSetupMissing("a", "https://x"), []);
});
