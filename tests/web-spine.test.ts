import { test } from "node:test";
import assert from "node:assert/strict";
import type { MemoryProposal, Msg, RunView, TaskView, TurnView } from "@hub/contracts";
import {
  attachmentTargets,
  buildSpine,
  buildTrack,
  expandedRunIds,
  openedWorkerWindow,
  pickAnswer,
  runAttention,
  sendMode,
  turnAttention,
} from "../apps/web/src/lib/spine.ts";

const T0 = 1_000_000;

function task(id: string, status: TaskView["status"], extra: Partial<TaskView> = {}): TaskView {
  return {
    id,
    worker: `W${id.slice(1)}`,
    title: `タスク ${id}`,
    model: "opus",
    modelUsed: status === "waiting" ? null : "opus",
    status,
    step: status === "done" ? "collect" : status === "waiting" ? null : "generate",
    attempt: 1,
    startedAt: status === "waiting" ? null : T0,
    finishedAt: status === "done" || status === "failed" ? T0 + 72_000 : null,
    progress: "",
    notes: [],
    attachments: [],
    dependsOn: [],
    reason: "",
    // 既定は「自動で動き、ワーカー窓を開いた」タスク（未開始・順番待ちは窓なし）
    windowOpened: status === "waiting" || status === "queued" ? undefined : true,
    ...extra,
  };
}

function turn(turnId: string, kind: TurnView["kind"], status: TurnView["status"], extra: Partial<TurnView> = {}): TurnView {
  return {
    turnId,
    kind,
    round: 1,
    status,
    step: null,
    model: "auto",
    modelUsed: "auto",
    attempt: 1,
    startedAt: T0,
    finishedAt: status === "done" ? T0 + 1000 : null,
    progress: "",
    reason: "",
    notes: [],
    ...extra,
  };
}

function run(extra: Partial<RunView> = {}): RunView {
  return {
    id: "r1",
    threadId: "t1",
    clientRequestId: "c1",
    text: "依頼",
    status: "done",
    phase: "done",
    mode: "delegate",
    round: 1,
    version: 3,
    concurrency: 3,
    modelPreference: "assign",
    planRepaired: false,
    degraded: null,
    reason: "",
    attachments: [
      { name: "a.pdf", size: 2048 },
      { name: "b.xlsx", size: 4096 },
    ],
    turns: [turn("plan", "plan", "done"), turn("integrate-1", "integrate", "done")],
    tasks: [task("T1", "done", { attachments: ["a.pdf"] }), task("T2", "done", { attachments: ["b.xlsx"] })],
    notes: [],
    memory: [],
    createdAt: T0,
    startedAt: T0,
    finishedAt: T0 + 168_000,
    ...extra,
  };
}

const msg = (label: string, text = "回答", runId = "r1"): Msg => ({ id: `m-${label}`, threadId: "t1", runId, role: "assistant", label, text, revision: 1 });

test("buildTrack: 6 段トラックの状態", () => {
  assert.deepEqual(buildTrack("done", "collect"), Array(6).fill("done"));
  assert.deepEqual(buildTrack("waiting", null), Array(6).fill("todo"));
  assert.deepEqual(buildTrack("running", "generate"), ["done", "done", "done", "done", "active", "todo"]);
  assert.deepEqual(buildTrack("retrying", "model"), ["done", "warn", "todo", "todo", "todo", "todo"]);
  assert.deepEqual(buildTrack("failed", "attach"), ["done", "done", "fail", "todo", "todo", "todo"]);
});

test("buildSpine: 完了 run のレーン・要約・足元行", () => {
  const s = buildSpine(run(), [msg("final", "結論 [W1]")], [], T0 + 200_000);
  assert.equal(s.kind, "delegate");
  assert.equal(s.workers.state, "done");
  assert.equal(s.workers.summary, "2 ワーカー・すべて回収済み");
  assert.equal(s.workers.lanes[0].elapsed, "1分12秒");
  assert.equal(s.workers.lanes[0].label, "回収済み");
  assert.equal(s.answer.state, "done");
  assert.equal(s.answer.text, "結論 [W1]");
  assert.equal(s.answer.footLine, "W1・W2 を統合");
  assert.equal(s.answer.elapsed, "2分48秒");
  assert.equal(s.collapsedSummary, "計画 2 タスク・2 ワーカー回収・2分48秒");
  assert.equal(s.workers.windowsLine, "ワーカー用ウィンドウ 2 つを閉じました");
});

test("buildSpine: 実行中（モデル切替・再送・待機）", () => {
  const r = run({
    status: "running",
    phase: "workers",
    finishedAt: null,
    turns: [turn("plan", "plan", "done")],
    tasks: [
      task("T1", "done"),
      task("T2", "running", { progress: "推論 42 秒", startedAt: T0 }),
      task("T3", "retrying", { model: "gpt", modelUsed: "auto", step: "model", notes: [{ code: "MODEL_FALLBACK", text: "", at: T0 }] }),
      task("T4", "waiting", { dependsOn: ["T1", "T2", "T3"] }),
    ],
  });
  const s = buildSpine(r, [], [], T0 + 68_000);
  assert.equal(s.workers.state, "active");
  assert.equal(s.workers.summary, "実行中 2・完了 1・待機 1");
  const [, w2, w3, w4] = s.workers.lanes;
  assert.equal(w2.label, "生成中・推論 42 秒");
  assert.equal(w2.elapsed, "1分08秒");
  assert.equal(w3.swapped, true);
  assert.equal(w3.label, "再送中");
  assert.equal(w3.notes[0].code, "MODEL_FALLBACK");
  assert.ok(w3.notes[0].text.includes("auto"));
  assert.equal(w4.waitingOn, "T1〜T3 の完了待ち");
  assert.equal(w4.elapsed, "—");
  assert.equal(s.answer.pendingLine, "統合待ち（残り 3 ワーカー）");
  assert.equal(s.workers.windowsLine, "ワーカー用ウィンドウ 2 つが稼働中");
  assert.equal(s.plan.rows[3].dependsLabel, "T1〜T3 完了後");
});

test("buildSpine: direct と単一ワーカー縮退", () => {
  const d = buildSpine(run({ mode: "direct", tasks: [], turns: [turn("plan", "plan", "done")] }), [msg("final", "直接の回答")], [], T0);
  assert.equal(d.kind, "direct");
  assert.equal(d.answer.text, "直接の回答");
  assert.equal(d.answer.footLine, "オーケストレーターが直接回答");
  const g = buildSpine(run({ planRepaired: true, degraded: "single_worker", tasks: [task("T1", "done")] }), [msg("T1", "単一")], [], T0);
  assert.equal(g.answer.text, "単一");
  assert.deepEqual(g.plan.warnLines, ["計画 JSON を 1 回修復しました", "計画を読み取れなかったため単一ワーカーで回答しました"]);
});

test("buildSpine: ワーカー失敗は欠落として明記", () => {
  const s = buildSpine(run({ tasks: [task("T1", "done"), task("T2", "failed", { reason: "NO_RESPONSE" })] }), [msg("final")], [], T0);
  assert.equal(s.answer.missing.length, 1);
  assert.equal(s.answer.missing[0].worker, "W2");
  assert.ok(s.answer.missing[0].reason.includes("165 秒"));
  assert.equal(s.workers.summary, "2 ワーカー・回収 1・欠落 1");
});

test("pickAnswer: Msg.label 規約（最終回答は必ず final。plan・integrate-n・ワーカー出力は回答にしない）", () => {
  const r = run();
  assert.equal(pickAnswer(r, [msg("plan", "p"), msg("integrate-1", "a"), msg("T1", "w"), msg("final", "b")])?.text, "b");
  assert.equal(pickAnswer(r, [msg("integrate-1", "a")]), null);
  assert.equal(pickAnswer(r, [msg("plan", "p")]), null);
  assert.equal(pickAnswer(run({ mode: "direct" }), [msg("plan", "p")]), null);
  assert.equal(pickAnswer(r, [msg("T1", "w")]), null);
  assert.equal(pickAnswer(r, [msg("final", "他の run", "r2")]), null);
  // 単一ワーカー縮退の生成中だけは T1 の暫定本文を出す
  assert.equal(pickAnswer(run({ degraded: "single_worker" }), [msg("T1", "暫定")])?.text, "暫定");
});

test("手動モード（MANUAL）は異常扱いしない：レーンは中立、要対応に数えない", () => {
  const s = buildSpine(
    run({ status: "waiting_user", phase: "workers", tasks: [task("T1", "waiting_user", { reason: "MANUAL" }), task("T2", "waiting_user", { reason: "ATTACH_FAILED" })] }),
    [],
    [],
    T0,
  );
  assert.equal(s.workers.lanes[0].tone, "idle");
  assert.equal(s.workers.lanes[0].label, "手動待ち");
  assert.equal(s.workers.lanes[1].tone, "warn");
  assert.equal(s.workers.counts.attention, 1);
  assert.equal(s.workers.counts.manual, 1);
});

test("要対応の操作は API が受け付ける decision だけ", () => {
  const allowed = new Set(["retry", "without_attachments", "abandon", "integrate_partial"]);
  const attach = turnAttention("T2", "W2", "ATTACH_FAILED", false);
  assert.deepEqual(
    attach.actions.map((a) => (a.kind === "decision" ? a.decision : a.kind)),
    ["retry", "without_attachments", "abandon"],
  );
  assert.equal(attach.manual?.turnId, "T2");
  const cdp = turnAttention("T1", "W1", "CDP_OFFLINE", false);
  assert.deepEqual(cdp.actions.map((a) => a.kind), ["reconnect", "decision"]);
  const manual = turnAttention("plan", "オーケストレーター", "MANUAL", true);
  assert.deepEqual(manual.actions.map((a) => (a.kind === "decision" ? a.decision : a.kind)), ["abandon"]);
  for (const m of [attach, cdp, manual]) for (const a of m.actions) if (a.kind === "decision") assert.ok(allowed.has(a.decision));

  const ra = runAttention(run({ status: "needs_attention", phase: "workers", reason: "COPILOT_LIMIT_AUTO" }));
  assert.equal(ra.turnId, "run");
  assert.deepEqual(ra.actions.map((a) => (a.kind === "decision" ? a.decision : a.kind)), ["retry", "integrate_partial", "cancel"]);
  // 回収済みが無ければ「残りで統合」は出さない
  const none = runAttention(run({ status: "needs_attention", tasks: [task("T1", "failed")] }));
  assert.ok(!none.actions.some((a) => a.kind === "decision" && a.decision === "integrate_partial"));
});

test("attachmentTargets: 指揮＋計画で挙がったワーカー", () => {
  const r = run({ tasks: [task("T1", "done", { attachments: ["a.pdf"] }), task("T3", "done", { attachments: ["a.pdf", "b.xlsx"] })] });
  assert.deepEqual(attachmentTargets(r, "a.pdf"), ["指揮", "W1", "W3"]);
  assert.deepEqual(attachmentTargets(r, "b.xlsx"), ["指揮", "W3"]);
});

test("expandedRunIds / sendMode：畳みと送信モード（実行中 1＋予約 1）", () => {
  const a = run({ id: "a", createdAt: 1 });
  const b = run({ id: "b", createdAt: 2 });
  const c = run({ id: "c", createdAt: 3 });
  assert.deepEqual([...expandedRunIds([a, b, c])], ["c"]);
  assert.deepEqual([...expandedRunIds([{ ...a, status: "needs_attention" }, b, c])].sort(), ["a", "c"]);
  assert.equal(sendMode([a]), "send");
  assert.equal(sendMode([{ ...a, status: "running" }]), "reserve");
  assert.equal(sendMode([{ ...a, status: "running" }, { ...b, status: "queued" }]), "full");
});

test("記憶の段：承認待ち件数", () => {
  const p = { id: "p1", runId: "r1", status: "pending" } as MemoryProposal;
  const s = buildSpine(run(), [msg("final")], [p, { ...p, id: "p2", status: "approved" }], T0);
  assert.equal(s.memory.pending, 1);
  assert.equal(s.memory.visible, true);
  assert.equal(s.memory.state, "active");
});

// ---------- 手動導線・操作と受理条件の対応表（apps/server/src/engine/engine.ts） ----------

type Op = { turnId: string; op: string };

/**
 * サーバーが受け付ける条件（engine.ts の decideTurn / applyRunDecision / applyTurnDecision / submitManualResponse /
 * cancelRun を写したもの）。UI が出す操作はすべてここで受理されなければならない。
 */
function serverAccepts(r: RunView, o: Op): boolean {
  const closed = r.status === "done" || r.status === "cancelled" || r.status === "failed";
  if (o.op === "cancel") return !closed;
  if (closed) return false;
  const t = r.turns.find((x) => x.turnId === o.turnId) ?? null;
  const k = r.tasks.find((x) => x.id === o.turnId) ?? null;
  const status = t?.status ?? k?.status;
  if (o.op === "manual") return (status === "waiting_user" || status === "failed") && (t?.startedAt ?? k?.startedAt) != null;
  if (o.turnId === "run") {
    if (r.status !== "needs_attention" && r.status !== "waiting_user") return false;
    if (o.op === "retry" || o.op === "abandon") return true;
    if (o.op === "integrate_partial") return r.tasks.some((x) => x.status === "done");
    return false;
  }
  if (status !== "waiting_user" && status !== "failed") return false;
  return o.op === "retry" || o.op === "without_attachments" || o.op === "abandon" || o.op === "reconnect";
}

/** buildSpine が画面に出す操作をすべて集める（スパイン・レーン・run 単位） */
function offered(r: RunView): Op[] {
  const s = buildSpine(r, [], [], T0);
  const out: Op[] = [];
  const add = (m: ReturnType<typeof turnAttention> | null) => {
    if (!m) return;
    for (const a of m.actions) out.push({ turnId: a.kind === "cancel" ? "run" : m.turnId, op: a.kind === "decision" ? a.decision : a.kind });
    if (m.manual) out.push({ turnId: m.manual.turnId, op: "manual" });
  };
  add(s.plan.attention);
  add(s.answer.attention);
  add(s.runAttention);
  for (const l of s.workers.lanes) add(l.attention);
  if (s.cancelAt === "ask" || s.cancelAt === "foot" || s.cancelAt === "composer") out.push({ turnId: "run", op: "cancel" });
  return out;
}

const SCENES: Record<string, RunView> = {
  manualPlan: run({ status: "waiting_user", phase: "plan", mode: null, tasks: [], turns: [turn("plan", "plan", "waiting_user", { reason: "MANUAL" })] }),
  repairPlan: run({ status: "waiting_user", phase: "plan", mode: null, tasks: [], turns: [turn("plan", "plan", "waiting_user", { reason: "PLAN_REPAIR", attempt: 2 })] }),
  manualWorkers: run({
    status: "waiting_user",
    phase: "workers",
    turns: [turn("plan", "plan", "done")],
    tasks: [task("T1", "done"), task("T2", "waiting_user", { reason: "MANUAL" })],
  }),
  attachWorker: run({
    status: "waiting_user",
    phase: "workers",
    turns: [turn("plan", "plan", "done")],
    tasks: [task("T1", "running"), task("T2", "waiting_user", { reason: "ATTACH_FAILED" })],
  }),
  planFailed: run({ status: "needs_attention", phase: "plan", mode: null, reason: "UNKNOWN_DOM", tasks: [], turns: [turn("plan", "plan", "failed", { reason: "UNKNOWN_DOM" })] }),
  integrateFailed: run({
    status: "needs_attention",
    phase: "integrate",
    reason: "NO_RESPONSE",
    turns: [turn("plan", "plan", "done"), turn("integrate-1", "integrate", "failed", { reason: "NO_RESPONSE" })],
  }),
  workersFailed: run({
    status: "needs_attention",
    phase: "workers",
    reason: "ALL_WORKERS_FAILED",
    turns: [turn("plan", "plan", "done")],
    tasks: [task("T1", "failed", { reason: "INPUT_MISMATCH" }), task("T2", "failed", { reason: "ABANDONED" }), task("T3", "skipped", { reason: "DEPENDENCY_FAILED" })],
  }),
  limitWithDone: run({
    status: "needs_attention",
    phase: "workers",
    reason: "COPILOT_LIMIT_AUTO",
    turns: [turn("plan", "plan", "done")],
    tasks: [task("T1", "done"), task("T2", "failed", { reason: "COPILOT_LIMIT_AUTO" }), task("T3", "waiting")],
  }),
  busyPlan: run({ status: "needs_attention", phase: "plan", mode: null, reason: "COPILOT_BUSY", tasks: [], turns: [turn("plan", "plan", "failed", { reason: "COPILOT_BUSY" })] }),
  tempChat: run({ status: "needs_attention", phase: "plan", mode: null, reason: "TEMP_CHAT_ON", tasks: [], turns: [turn("plan", "plan", "failed", { reason: "TEMP_CHAT_ON" })] }),
  runningFailedWorker: run({
    status: "running",
    phase: "workers",
    turns: [turn("plan", "plan", "done")],
    tasks: [task("T1", "running"), task("T2", "failed", { reason: "NO_RESPONSE" })],
  }),
  queued: run({ status: "queued", phase: "plan", mode: null, tasks: [], turns: [] }),
  running: run({ status: "running", phase: "workers", turns: [turn("plan", "plan", "done")], tasks: [task("T1", "running")] }),
};

test("対応表：画面に出す操作はすべてサーバーが受理する（手動・decision・中止）", () => {
  for (const [name, r] of Object.entries(SCENES)) {
    for (const o of offered(r)) assert.ok(serverAccepts(r, o), `${name}: ${o.turnId} ${o.op} はサーバーが受理しない`);
  }
});

test("対応表：needs_attention で止まった失敗 turn には「手動で進める」を出す", () => {
  const has = (r: RunView, turnId: string) => offered(r).some((o) => o.turnId === turnId && o.op === "manual");
  // オーケストレーター（計画・統合）の失敗：UNKNOWN_DOM・NO_RESPONSE・COPILOT_BUSY・TEMP_CHAT_ON …
  assert.ok(has(SCENES.planFailed, "plan"));
  assert.ok(has(SCENES.busyPlan, "plan"));
  assert.ok(has(SCENES.tempChat, "plan"));
  assert.ok(has(SCENES.integrateFailed, "integrate-1"));
  // 統合のプロンプトは計画と同じ会話の続き
  assert.equal(runAttention(SCENES.integrateFailed).manual?.sameChat, true);
  assert.equal(runAttention(SCENES.planFailed).manual?.sameChat, false);
  // 失敗したワーカー：手動続行できる（外した・依存先の失敗で省略したものは出さない）
  assert.ok(has(SCENES.workersFailed, "T1"));
  assert.ok(!has(SCENES.workersFailed, "T2"));
  assert.ok(!has(SCENES.workersFailed, "T3"));
  assert.ok(has(SCENES.limitWithDone, "T2"));
  // run が止まっていない（欠落として自動で統合へ進む）失敗ワーカーには出さない
  assert.ok(!has(SCENES.runningFailedWorker, "T2"));
});

test("対応表：手動待ちのワーカーには「このワーカーを外して続行」、PLAN_REPAIR に再試行は出さない", () => {
  const lane = buildSpine(SCENES.manualWorkers, [], [], T0).workers.lanes[1];
  assert.deepEqual(lane.attention?.actions.map((a) => (a.kind === "decision" ? a.decision : a.kind)), ["abandon"]);
  assert.equal(lane.attention?.actions[0].label, "このワーカーを外して続行");
  const repair = buildSpine(SCENES.repairPlan, [], [], T0).plan.attention;
  assert.ok(repair && !repair.actions.some((a) => a.kind === "decision" && a.decision === "retry"));
  assert.equal(repair?.manual?.sameChat, true);
  const tooLong = turnAttention("plan", "オーケストレーター", "PROMPT_TOO_LONG", true);
  assert.ok(!tooLong.actions.some((a) => a.kind === "decision" && a.decision === "retry"));
});

test("対応表：「残りの結果で統合」はワーカー段の needs_attention だけ", () => {
  const ops = (r: RunView) => runAttention(r).actions.map((a) => (a.kind === "decision" ? a.decision : a.kind));
  assert.ok(ops(SCENES.limitWithDone).includes("integrate_partial"));
  assert.ok(!ops(SCENES.integrateFailed).includes("integrate_partial"));
});

test("手動の手順は turn の理由・試行回数が変わったら作り直す（計画修復で古いプロンプトを持ち越さない）", () => {
  const a = buildSpine(SCENES.manualPlan, [], [], T0).plan.attention?.manual;
  const b = buildSpine(SCENES.repairPlan, [], [], T0).plan.attention?.manual;
  assert.ok(a && b);
  assert.equal(a.turnId, b.turnId);
  assert.notEqual(a.key, b.key);
  // 同じ turn・同じ理由・同じ試行回数なら同じキー（他レーンの更新で貼り付け途中の回答を消さない）
  const again = buildSpine({ ...SCENES.manualPlan, version: 99 }, [], [], T0).plan.attention?.manual;
  assert.equal(again?.key, a.key);
});

test("対応表：終了していない run には必ず run 単位の中止がある", () => {
  const statuses = ["queued", "running", "waiting_user", "needs_attention"] as const;
  const cases: RunView[] = [...Object.values(SCENES).filter((r) => statuses.includes(r.status as (typeof statuses)[number]))];
  for (const st of statuses) assert.ok(cases.some((r) => r.status === st), `${st} の場面が無い`);
  for (const r of cases) {
    const s = buildSpine(r, [], [], T0);
    assert.notEqual(s.cancelAt, null, `${r.status}/${r.phase} に中止が無い`);
    if (s.cancelAt === "attention") {
      const models = [s.runAttention, s.plan.attention, s.answer.attention].filter((m) => m !== null);
      const runCancel = models.some((m) => m.actions.some((a) => a.kind === "cancel" || (a.kind === "decision" && a.decision === "abandon" && m.turnId !== "run" && !m.turnId.startsWith("T"))));
      assert.ok(runCancel, `${r.status}/${r.phase} の要対応に run の中止が無い`);
    }
  }
  // ワーカーだけが操作待ちの waiting_user はスパイン末尾に「依頼を中止」
  assert.equal(buildSpine(SCENES.attachWorker, [], [], T0).cancelAt, "foot");
  assert.equal(buildSpine(SCENES.manualPlan, [], [], T0).cancelAt, "attention");
  for (const st of ["done", "cancelled", "failed"] as const) assert.equal(buildSpine(run({ status: st }), [], [], T0).cancelAt, null);
});

test("手動モード：ワーカー窓を開いていない run で「ワーカー用ウィンドウを閉じました」と出さない", () => {
  // 手動の貼り戻しは、未開始のタスクに startedAt＝finishedAt を入れる（engine.ts submitManualResponse）。窓は開かない
  const manualDone = (id: string) => task(id, "done", { startedAt: T0 + 5_000, finishedAt: T0 + 5_000, windowOpened: undefined });
  const s = buildSpine(run({ tasks: [manualDone("T1"), manualDone("T2")] }), [msg("final")], [], T0);
  assert.equal(s.workers.windowsLine, "");
  // 手動で貼り戻したレーンに「0分00秒」を出さない
  assert.equal(s.workers.lanes[0].elapsed, "");
  // 統合段でも同じ
  const integ = buildSpine(
    run({
      status: "waiting_user",
      phase: "integrate",
      finishedAt: null,
      tasks: [manualDone("T1"), manualDone("T2")],
      turns: [turn("plan", "plan", "done"), turn("integrate-1", "integrate", "waiting_user", { reason: "MANUAL", startedAt: null })],
    }),
    [],
    [],
    T0,
  );
  assert.equal(integ.workers.windowsLine, "");
  // 自動で窓を開いたタスクと、手動で貼り戻したタスクが混ざる run：開いた分だけ数える
  const mixed = buildSpine(run({ tasks: [task("T1", "done"), manualDone("T2"), task("T3", "done")] }), [msg("final")], [], T0);
  assert.equal(mixed.workers.windowsLine, "ワーカー用ウィンドウ 2 つを閉じました");
  assert.equal(openedWorkerWindow(task("T1", "waiting_user", { reason: "MANUAL", startedAt: null, windowOpened: undefined })), false);
  assert.equal(openedWorkerWindow({ windowOpened: undefined }), false);
  assert.equal(openedWorkerWindow({ windowOpened: false }), false);
  assert.equal(openedWorkerWindow({ windowOpened: true }), true);
});

test("windowOpened：窓を開く前に失敗して手動で確定した run では「閉じました」を出さない（時刻から推測しない）", () => {
  // 起動段で失敗（窓は開けていない）→ needs_attention → 手動で貼り戻して確定。開始＜終了になるが窓は開いていない
  const failedThenManual = (id: string) =>
    task(id, "done", { step: "launch", startedAt: T0, finishedAt: T0 + 95_000, windowOpened: undefined, notes: [{ code: "INFO", text: "手動で確定", at: T0 + 95_000 }] });
  const s = buildSpine(run({ tasks: [failedThenManual("T1"), failedThenManual("T2")] }), [msg("final")], [], T0 + 200_000);
  assert.equal(s.workers.windowsLine, "");
  // v1.0.0 で保存された run（windowOpened が無い）も数えない
  const legacy = buildSpine(run({ tasks: [task("T1", "done", { windowOpened: undefined })] }), [msg("final")], [], T0 + 200_000);
  assert.equal(legacy.workers.windowsLine, "");
  // 自動で窓を開いた run では出す
  const auto = buildSpine(run({ tasks: [task("T1", "done"), task("T2", "done")] }), [msg("final")], [], T0 + 200_000);
  assert.equal(auto.workers.windowsLine, "ワーカー用ウィンドウ 2 つを閉じました");
  // 窓を開いたあと失敗して手動で確定したタスクは数える（窓は実際に開いて閉じた）
  const opened = buildSpine(run({ tasks: [task("T1", "done", { startedAt: T0 + 5_000, finishedAt: T0 + 5_000 })] }), [msg("final")], [], T0 + 200_000);
  assert.equal(opened.workers.windowsLine, "ワーカー用ウィンドウ 1 つを閉じました");
});

test("windowOpened：「稼働中」は窓を開いて実行中のタスクだけを数える（順番待ち・起動前は数えない）", () => {
  const r = run({
    status: "running",
    phase: "workers",
    finishedAt: null,
    tasks: [
      task("T1", "running"),
      task("T2", "running", { step: "launch", windowOpened: undefined }),
      task("T3", "queued", { startedAt: null }),
    ],
  });
  const s = buildSpine(r, [], [], T0 + 10_000);
  assert.equal(s.workers.windowsLine, "ワーカー用ウィンドウ 1 つが稼働中");
  // まだどの窓も開いていない：稼働中とも閉じましたとも言わない
  const none = buildSpine(run({ ...r, tasks: [task("T1", "running", { step: "launch", windowOpened: undefined })] }), [], [], T0 + 10_000);
  assert.equal(none.workers.windowsLine, "");
});

test("手動モード：統合の手動待ちは「統合の途中で止まっています」ではなく手動待ちの文言", () => {
  const base = {
    status: "waiting_user" as const,
    phase: "integrate" as const,
    finishedAt: null,
    tasks: [task("T1", "done"), task("T2", "done")],
  };
  const manual = buildSpine(
    run({ ...base, turns: [turn("plan", "plan", "done"), turn("integrate-1", "integrate", "waiting_user", { reason: "MANUAL" })] }),
    [],
    [],
    T0,
  );
  assert.match(manual.answer.pendingLine, /^統合は手動待ち/);
  assert.equal(manual.answer.manualWait, true);
  assert.equal(manual.answer.state, "active");
  // 自動実行で本当に止まった統合（要対応の理由）は従来どおり
  const stuck = buildSpine(
    run({ ...base, turns: [turn("plan", "plan", "done"), turn("integrate-1", "integrate", "waiting_user", { reason: "NO_RESPONSE" })] }),
    [],
    [],
    T0,
  );
  assert.equal(stuck.answer.pendingLine, "統合の途中で止まっています");
  assert.equal(stuck.answer.manualWait, false);
  const failed = buildSpine(
    run({ ...base, status: "needs_attention", reason: "UNKNOWN_DOM", turns: [turn("plan", "plan", "done"), turn("integrate-1", "integrate", "failed", { reason: "UNKNOWN_DOM" })] }),
    [],
    [],
    T0,
  );
  assert.equal(failed.answer.pendingLine, "統合の途中で止まっています");
});

test("手動モード：直接回答の手動待ちで「作成中」、手動待ちだけのワーカー段で「実行中 0」と出さない", () => {
  const direct = buildSpine(
    run({ status: "waiting_user", phase: "plan", mode: "direct", finishedAt: null, tasks: [], turns: [turn("plan", "plan", "waiting_user", { reason: "MANUAL" })] }),
    [],
    [],
    T0,
  );
  assert.ok(!direct.answer.pendingLine.includes("作成中"));
  assert.equal(direct.answer.pendingLine, "回答は手動待ち");
  // 手動待ちの表示（読み上げ「手動待ち」）は計画の段に出る
  assert.equal(direct.plan.manualWait, true);
  const workers = buildSpine(
    run({
      status: "waiting_user",
      phase: "workers",
      finishedAt: null,
      tasks: [task("T1", "waiting_user", { reason: "MANUAL", startedAt: null }), task("T2", "waiting_user", { reason: "MANUAL", startedAt: null })],
    }),
    [],
    [],
    T0,
  );
  assert.equal(workers.workers.summary, "完了 0・手動待ち 2");
  assert.equal(workers.workers.manualWait, true);
  assert.equal(workers.workers.windowsLine, "");
  // 自動で動いているときは従来どおり「実行中 N」を出す
  const auto = buildSpine(run({ status: "running", phase: "workers", finishedAt: null, tasks: [task("T1", "running"), task("T2", "done")] }), [], [], T0);
  assert.ok(auto.workers.summary.startsWith("実行中 1"));
  assert.equal(auto.workers.manualWait, false);
});
