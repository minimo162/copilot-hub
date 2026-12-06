/** RunView → 運行表（スパイン ①〜⑤）の表示モデル（純関数。CONTRACT §3.5・§3.6） */

import type {
  MemoryProposal,
  ModelKey,
  Msg,
  RunNote,
  RunView,
  TaskView,
  TurnDecisionKind,
  TurnStatus,
  TurnView,
} from "@hub/contracts";
import { MSG_LABELS, TURN_STEPS } from "@hub/contracts";
import { elapsedBetween, formatDependsOn, formatIdRange } from "./format";
import {
  NOTE_LABELS,
  NEUTRAL_REASONS,
  STEP_LABELS,
  TURN_STATUS_LABELS,
  TURN_STATUS_TONE,
  describeReason,
  reasonCode,
  type Tone,
} from "./labels";

export type NodeState = "done" | "active" | "wait" | "warn" | "bad" | "off";
export type TrackCell = "done" | "active" | "warn" | "fail" | "todo";
export type StatusIcon = "check" | "spin" | "clock" | "retry" | "alert" | "x" | "skip" | "stop";

export interface NoteLine {
  tone: Tone;
  text: string;
  code: string;
}

/** 画面に出す操作（すべて API が受け付けるものだけ。CONTRACT §5） */
export type AttentionAction =
  | { kind: "decision"; decision: TurnDecisionKind; label: string; strong: boolean }
  | { kind: "reconnect"; label: string }
  | { kind: "cancel"; label: string };

/** 手動フォールバック（プロンプト取得 → 貼り付け → 確定）の対象 turn */
export interface ManualTarget {
  /** manual-response / prompt API の turnId（plan・integrate-n・T1…） */
  turnId: string;
  /**
   * 手順の再マウント用キー。turn の reason・attempt が変わったら（計画修復の依頼に差し替わった等）
   * 必ず別の値になり、古いプロンプト・添付名・貼り付け途中の回答を持ち越さない。
   */
  key: string;
  /** 直前と同じ Copilot のチャットへ送る turn（計画修復・自動実行で止まった統合） */
  sameChat: boolean;
}

export interface AttentionModel {
  /** decision API の turnId（run 全体は "run"） */
  turnId: string;
  scope: "turn" | "run";
  who: string;
  code: string;
  /** 理由の平文（空なら理由行を出さない：失敗レーンは注記行に理由が出ているため） */
  text: string;
  actions: AttentionAction[];
  /** 手動フォールバック（サーバーが manual-response を受理する turn だけ） */
  manual: ManualTarget | null;
}

export interface LaneModel {
  worker: string;
  taskId: string;
  title: string;
  model: ModelKey;
  modelUsed: ModelKey | null;
  swapped: boolean;
  status: TurnStatus;
  label: string;
  tone: Tone;
  icon: StatusIcon;
  elapsed: string;
  track: TrackCell[];
  trackLabel: string;
  notes: NoteLine[];
  waitingOn: string;
  attachments: string[];
  dependsOn: string[];
  round: number;
  attention: AttentionModel | null;
}

export interface PlanRow {
  id: string;
  title: string;
  worker: string;
  model: ModelKey;
  attachments: string[];
  dependsLabel: string;
  isReview: boolean;
  round: number;
}

export interface SpineModel {
  runId: string;
  kind: "delegate" | "direct" | "pending";
  status: RunView["status"];
  ask: { state: NodeState };
  plan: {
    state: NodeState;
    rows: PlanRow[];
    concurrency: number;
    orchestratorModel: ModelKey | null;
    warnLines: string[];
    activeText: string;
    attention: AttentionModel | null;
    json: string;
    /** 手動の手順待ち（異常ではない。実行中の表示にしない） */
    manualWait: boolean;
  };
  workers: {
    state: NodeState;
    lanes: LaneModel[];
    counts: { running: number; done: number; waiting: number; failed: number; attention: number; manual: number };
    recovered: number;
    windowsLine: string;
    summary: string;
    /** 手動待ちのワーカーだけが残っている（実行中・要対応なし） */
    manualWait: boolean;
  };
  answer: {
    state: NodeState;
    text: string | null;
    streaming: boolean;
    pendingLine: string;
    missing: { worker: string; reason: string }[];
    footLine: string;
    elapsed: string;
    attention: AttentionModel | null;
    direct: boolean;
    degraded: boolean;
    /** 回答（統合・直接回答）が手動の手順待ち */
    manualWait: boolean;
  };
  memory: {
    state: NodeState;
    visible: boolean;
    pending: number;
  };
  runAttention: AttentionModel | null;
  /**
   * run 単位の中止をどこに出すか（終了していない run には必ずどこかに出す）：
   * ask＝①の「予約を取り消す」／attention＝要対応の操作群（「依頼を中止」）／composer＝入力欄の「中止」／foot＝スパイン末尾
   */
  cancelAt: CancelPlacement;
  /** 過去 run を畳んだときの 1 行要約 */
  collapsedSummary: string;
}

export type CancelPlacement = "ask" | "attention" | "composer" | "foot" | null;

/** run 単位の中止の置き場所（CONTRACT §5 POST /runs/:id/cancel は終了前ならいつでも受理） */
export function cancelPlacement(run: RunView, orchestratorAttention: boolean): CancelPlacement {
  switch (run.status) {
    case "queued":
      return "ask";
    case "needs_attention":
      return "attention";
    case "running":
      return "composer";
    case "waiting_user":
      // オーケストレーター turn の操作待ちは「依頼を中止」（abandon → run cancelled）が操作群にある
      return orchestratorAttention ? "attention" : "foot";
    case "done":
    case "cancelled":
    case "failed":
      return null;
  }
}

const ACTIVE: readonly TurnStatus[] = ["running", "retrying", "queued"];

function stepIndex(step: TaskView["step"]): number {
  return step ? TURN_STEPS.indexOf(step) : -1;
}

/** 6 段トラック（起動/切替/添付/送信/生成/回収） */
export function buildTrack(status: TurnStatus, step: TaskView["step"]): TrackCell[] {
  const at = stepIndex(step);
  return TURN_STEPS.map((_, i): TrackCell => {
    switch (status) {
      case "done":
        return "done";
      case "waiting":
      case "queued":
        return "todo";
      case "skipped":
      case "cancelled":
        return at >= 0 && i < at ? "done" : "todo";
      case "running":
        return i < at ? "done" : i === at ? "active" : "todo";
      case "retrying":
      case "waiting_user":
        return i < at ? "done" : i === at ? "warn" : "todo";
      case "failed":
        return i < at ? "done" : i === at ? "fail" : "todo";
    }
  });
}

function trackLabel(status: TurnStatus, step: TaskView["step"]): string {
  const name = step ? STEP_LABELS[step] : "";
  switch (status) {
    case "done":
      return "6 段すべて完了";
    case "waiting":
    case "queued":
      return "未開始";
    case "running":
      return name ? `${name}の段を実行中` : "実行中";
    case "retrying":
      return name ? `${name}の段に戻って再実行中` : "再実行中";
    case "waiting_user":
      return name ? `${name}の段で操作待ち` : "操作待ち";
    case "failed":
      return name ? `${name}の段で失敗` : "失敗";
    case "skipped":
      return "実行しませんでした";
    case "cancelled":
      return "中止しました";
  }
}

function statusIcon(status: TurnStatus): StatusIcon {
  switch (status) {
    case "done":
      return "check";
    case "running":
      return "spin";
    case "waiting":
    case "queued":
      return "clock";
    case "retrying":
      return "retry";
    case "waiting_user":
      return "alert";
    case "failed":
      return "x";
    case "skipped":
      return "skip";
    case "cancelled":
      return "stop";
  }
}

function statusLabel(status: TurnStatus, step: TaskView["step"], progress: string): string {
  if (status === "running") {
    const base = step ? `${STEP_LABELS[step]}中` : "実行中";
    return progress ? `${base}・${progress}` : base;
  }
  return TURN_STATUS_LABELS[status];
}

function noteLines(notes: readonly RunNote[]): NoteLine[] {
  return notes.map((n) => ({
    tone: NOTE_LABELS[n.code].tone,
    text: n.text.trim() || NOTE_LABELS[n.code].text,
    code: n.code,
  }));
}

/** 手動の 3 手順の再マウント用キー（turn・理由・試行回数） */
export function manualKey(turnId: string, reason: string, attempt: number): string {
  return `${turnId}:${reasonCode(reason) || reason || "-"}:${attempt}`;
}

/**
 * waiting_user の turn に出す操作（CONTRACT §3.6・§5）。
 * サーバーは waiting_user の turn に retry・without_attachments・abandon と manual-response を受理する
 * （apps/server/src/engine/engine.ts の applyTurnDecision・submitManualResponse）。
 */
export function turnAttention(
  turnId: string,
  who: string,
  reason: string,
  orchestrator: boolean,
  attempt = 1,
): AttentionModel {
  const code = reasonCode(reason) || "MANUAL";
  const { text } = describeReason(reason || code);
  const abandon: AttentionAction = {
    kind: "decision",
    decision: "abandon",
    label: orchestrator ? "依頼を中止" : "このワーカーを外して続行",
    strong: false,
  };
  const retry: AttentionAction = { kind: "decision", decision: "retry", label: "再試行", strong: true };
  const actions: AttentionAction[] = [];
  switch (code) {
    case "ATTACH_FAILED":
      actions.push(retry, {
        kind: "decision",
        decision: "without_attachments",
        label: "添付なしで続行",
        strong: false,
      });
      break;
    case "CDP_OFFLINE":
      actions.push({ kind: "reconnect", label: "再接続して再開" });
      break;
    case "MANUAL":
    case "PLAN_REPAIR":
    case "PROMPT_TOO_LONG":
      // 手動の手順待ち・長さ超過：再試行しても同じ状態に戻るだけなので出さない
      break;
    default:
      actions.push({ ...retry, label: code === "SIGNIN_REQUIRED" ? "サインインしたので再試行" : "再試行" });
  }
  actions.push(abandon);
  // 自動実行で止まった統合のプロンプトは計画と同じ会話の続き（手動モードの統合だけが自己完結）
  const sameChat = code === "PLAN_REPAIR" || (turnId.startsWith("integrate-") && code !== "MANUAL");
  return {
    turnId,
    scope: "turn",
    who,
    code,
    text,
    actions,
    manual: { turnId, key: manualKey(turnId, reason || code, attempt), sameChat },
  };
}

/** 手動で続行できない失敗理由（本人の判断・中止・依存先の失敗による結果） */
const NO_MANUAL_REASONS: ReadonlySet<string> = new Set(["ABANDONED", "CANCELLED", "PARTIAL_INTEGRATE", "DEPENDENCY_FAILED"]);

/**
 * needs_attention の run で手動続行できる「失敗した」turn か。
 * サーバーは run が閉じておらず turn が failed なら manual-response を受理する（engine.ts submitManualResponse）。
 * 画面に出すのは run が needs_attention で止まっているときの、現在の段・現在のラウンドの turn だけ。
 */
export function canManualFailed(run: RunView, t: { status: TurnStatus; reason: string; startedAt: number | null; round?: number }): boolean {
  return (
    run.status === "needs_attention" &&
    t.status === "failed" &&
    t.startedAt != null &&
    (t.round ?? run.round) === run.round &&
    !NO_MANUAL_REASONS.has(reasonCode(t.reason))
  );
}

/** needs_attention の run に出す操作（turnId "run"：retry／integrate_partial、＋中止＋失敗したオーケストレーター turn の手動続行） */
export function runAttention(run: RunView): AttentionModel {
  const code = reasonCode(run.reason);
  const { text } = describeReason(run.reason || "要対応");
  const anyDone = run.tasks.some((t) => t.status === "done");
  const actions: AttentionAction[] = [{ kind: "decision", decision: "retry", label: "再試行", strong: true }];
  // 「残りの結果で統合」はワーカー段で止まったときだけ（統合段では意味を持たない）
  if (anyDone && run.mode === "delegate" && run.phase === "workers") {
    actions.push({ kind: "decision", decision: "integrate_partial", label: "残りの結果で統合", strong: false });
  }
  actions.push({ kind: "cancel", label: "依頼を中止" });
  let manual: ManualTarget | null = null;
  const orch = run.phase === "plan" ? turnOf(run, "plan") : run.phase === "integrate" ? turnOf(run, "integrate") : null;
  if (orch && canManualFailed(run, orch)) {
    manual = {
      turnId: orch.turnId,
      key: manualKey(orch.turnId, orch.reason, orch.attempt),
      sameChat: orch.kind === "integrate",
    };
  }
  return { turnId: "run", scope: "run", who: "run", code, text, actions, manual };
}

/** 手動モード等、異常ではない操作待ち（info・中立の調子） */
export function isNeutralWait(status: TurnStatus, reason: string): boolean {
  return status === "waiting_user" && NEUTRAL_REASONS.has(reasonCode(reason) || "MANUAL");
}

/**
 * そのタスクのためにワーカー用ウィンドウを実際に開いたか。
 * サーバーが `driver.open("worker")` に成功したタスクにだけ付ける `windowOpened: true` で判定する
 * （未設定＝窓を開いていない・最初から手動・v1.0.0 で保存された run。時刻からは推測しない）。
 */
export function openedWorkerWindow(task: Pick<TaskView, "windowOpened">): boolean {
  return task.windowOpened === true;
}

/** いまワーカー用ウィンドウが開いているタスク（窓を開いたうえで実行中・再送中のもの） */
function liveWorkerWindow(task: TaskView): boolean {
  return openedWorkerWindow(task) && (task.status === "running" || task.status === "retrying");
}

/** レーンの操作：操作待ちは turnAttention、needs_attention で止まった失敗ワーカーは手動続行だけ */
function laneAttention(run: RunView, task: TaskView): AttentionModel | null {
  if (task.status === "waiting_user") return turnAttention(task.id, task.worker, task.reason, false, task.attempt);
  if (canManualFailed(run, task)) {
    return {
      turnId: task.id,
      scope: "turn",
      who: task.worker,
      code: reasonCode(task.reason),
      text: "",
      actions: [],
      manual: { turnId: task.id, key: manualKey(task.id, task.reason, task.attempt), sameChat: false },
    };
  }
  return null;
}

function laneOf(run: RunView, task: TaskView, now: number): LaneModel {
  const neutral = isNeutralWait(task.status, task.reason);
  const swapped = task.modelUsed != null && task.modelUsed !== task.model;
  const waitingOn = task.status === "waiting" && task.dependsOn.length > 0 ? `${formatIdRange(task.dependsOn)} の完了待ち` : "";
  const notes = noteLines(task.notes);
  if ((task.status === "failed" || task.status === "skipped") && task.reason) {
    const d = describeReason(task.reason);
    notes.push({ tone: task.status === "failed" ? "bad" : "idle", text: d.text, code: d.code });
  }
  return {
    worker: task.worker,
    taskId: task.id,
    title: task.title,
    model: task.model,
    modelUsed: task.modelUsed,
    swapped,
    status: task.status,
    label: neutral ? "手動待ち" : statusLabel(task.status, task.step, task.progress),
    tone: neutral ? "idle" : TURN_STATUS_TONE[task.status],
    icon: neutral ? "clock" : statusIcon(task.status),
    // 手動で貼り戻したタスクは開始＝終了（同じ時刻）で「0分00秒」になり実態と違うため出さない
    elapsed: task.startedAt != null && task.startedAt === task.finishedAt ? "" : elapsedBetween(task.startedAt, task.finishedAt, now),
    track: buildTrack(task.status, task.step),
    trackLabel: trackLabel(task.status, task.step),
    notes,
    waitingOn,
    attachments: task.attachments,
    dependsOn: task.dependsOn,
    round: task.round ?? 1,
    attention: laneAttention(run, task),
  };
}

/**
 * run の最終回答本文を選ぶ（Msg.label 規約：最終回答は必ず `final`）。
 * 単一ワーカー縮退の生成中だけは T1 の暫定本文を出す。
 */
export function pickAnswer(run: RunView, messages: readonly Msg[]): Msg | null {
  const mine = messages.filter((m) => m.runId === run.id && m.role === "assistant");
  const byLabel = (label: string) => mine.find((m) => m.label === label) ?? null;
  const final = byLabel(MSG_LABELS.final);
  if (final) return final;
  if (run.degraded === "single_worker") return byLabel("T1");
  return null;
}

function workerOf(run: RunView, taskId: string): string {
  return run.tasks.find((t) => t.id === taskId)?.worker ?? taskId;
}

function turnOf(run: RunView, kind: TurnView["kind"]): TurnView | null {
  const list = run.turns.filter((t) => t.kind === kind);
  return list.length > 0 ? list[list.length - 1] : null;
}

function nodeFromTurn(t: TurnView | null, fallback: NodeState): NodeState {
  if (!t) return fallback;
  switch (t.status) {
    case "done":
      return "done";
    case "running":
    case "retrying":
    case "queued":
      return "active";
    case "waiting_user":
      return isNeutralWait(t.status, t.reason) ? "active" : "warn";
    case "failed":
      return "bad";
    case "waiting":
      return "wait";
    case "skipped":
    case "cancelled":
      return "off";
  }
}

const isReviewTitle = (title: string) => /レビュー|検証|突合|整合/.test(title);

/** 計画 JSON の表示用（RunView から再構成。プロンプト本文は RunView に含まれないため載せない） */
function planJson(run: RunView): string {
  if (run.mode !== "delegate") return "";
  const body = {
    mode: run.mode,
    concurrency: run.concurrency,
    tasks: run.tasks.map((t) => ({
      id: t.id,
      title: t.title,
      model: t.model,
      attachments: t.attachments,
      dependsOn: t.dependsOn,
    })),
  };
  return JSON.stringify(body, null, 2);
}

export function buildSpine(
  run: RunView,
  messages: readonly Msg[],
  proposals: readonly MemoryProposal[],
  now: number,
): SpineModel {
  const planTurn = turnOf(run, "plan");
  const integrateTurn = turnOf(run, "integrate");
  const kind: SpineModel["kind"] = run.mode === "direct" ? "direct" : run.mode === "delegate" ? "delegate" : "pending";
  const lanes = run.tasks.map((t) => laneOf(run, t, now));
  const answer = pickAnswer(run, messages);
  const finished = run.status === "done";
  const stopped = run.status === "cancelled" || run.status === "failed";

  const counts = {
    running: lanes.filter((l) => ACTIVE.includes(l.status)).length,
    done: lanes.filter((l) => l.status === "done").length,
    waiting: lanes.filter((l) => l.status === "waiting").length,
    failed: lanes.filter((l) => l.status === "failed" || l.status === "skipped" || l.status === "cancelled").length,
    attention: lanes.filter((l) => l.status === "waiting_user" && l.attention !== null && !NEUTRAL_REASONS.has(l.attention.code)).length,
    manual: lanes.filter((l) => l.status === "waiting_user" && l.attention !== null && NEUTRAL_REASONS.has(l.attention.code)).length,
  };
  const recovered = run.tasks.reduce((n, t) => n + t.notes.filter((x) => x.code !== "INFO").length, 0);

  // ② 計画
  const warnLines: string[] = [];
  if (run.planRepaired) warnLines.push(NOTE_LABELS.PLAN_REPAIRED.text);
  if (run.degraded === "single_worker") warnLines.push(NOTE_LABELS.DEGRADED_SINGLE_WORKER.text);
  const planAttention =
    planTurn && planTurn.status === "waiting_user"
      ? turnAttention(planTurn.turnId, "オーケストレーター", planTurn.reason, true, planTurn.attempt)
      : null;
  let planState = nodeFromTurn(planTurn, run.status === "queued" ? "wait" : "active");
  if (planState === "done" && warnLines.length > 0) planState = "done";
  const planActive =
    planTurn && (planTurn.status === "running" || planTurn.status === "retrying")
      ? `計画を作成中${planTurn.step ? `（${STEP_LABELS[planTurn.step]}）` : ""}${planTurn.progress ? `・${planTurn.progress}` : ""}`
      : run.status === "queued"
        ? "実行中の依頼が終わると始まります"
        : "";

  // ③ ワーカー
  let workersState: NodeState = "wait";
  if (lanes.length > 0) {
    if (counts.attention > 0) workersState = "warn";
    else if (counts.running > 0 || counts.manual > 0) workersState = "active";
    else if (lanes.every((l) => l.status === "done")) workersState = "done";
    else if (lanes.every((l) => ["done", "failed", "skipped", "cancelled"].includes(l.status)))
      workersState = counts.done > 0 ? "done" : "bad";
    else workersState = run.phase === "workers" ? "active" : "wait";
  }
  if (stopped && workersState === "active") workersState = "off";
  if (run.status === "needs_attention" && run.phase === "workers") workersState = "warn";
  // 窓を実際に開いたタスクだけを数える（サーバーの windowOpened。順番待ち・起動前・手動のタスクは窓を開いていない）
  const liveWindows = run.tasks.filter(liveWorkerWindow).length;
  const openedLanes = run.tasks.filter(openedWorkerWindow).length;
  const windowsLine =
    liveWindows > 0
      ? `ワーカー用ウィンドウ ${liveWindows} つが稼働中`
      : counts.running === 0 && openedLanes > 0 && (finished || stopped || run.phase === "integrate")
        ? `ワーカー用ウィンドウ ${openedLanes} つを閉じました`
        : "";
  const missing = run.tasks
    .filter((t) => t.status === "failed" || t.status === "skipped" || t.status === "cancelled")
    .map((t) => ({ worker: t.worker, reason: describeReason(t.reason || t.status).text || TURN_STATUS_LABELS[t.status] }));

  let workersSummary: string;
  if (finished || run.phase === "integrate" || run.phase === "done") {
    workersSummary =
      missing.length === 0 ? `${lanes.length} ワーカー・すべて回収済み` : `${lanes.length} ワーカー・回収 ${counts.done}・欠落 ${missing.length}`;
  } else {
    // 手動待ちだけで動いているときに「実行中 0」を先頭に出さない
    const parts = counts.running > 0 || counts.manual === 0 ? [`実行中 ${counts.running}`, `完了 ${counts.done}`] : [`完了 ${counts.done}`];
    if (counts.waiting > 0) parts.push(`待機 ${counts.waiting}`);
    if (counts.attention > 0) parts.push(`要対応 ${counts.attention}`);
    if (counts.manual > 0) parts.push(`手動待ち ${counts.manual}`);
    if (counts.failed > 0) parts.push(`失敗 ${counts.failed}`);
    workersSummary = lanes.length === 0 ? "" : parts.join("・");
  }

  // ④ 回答
  const integrateAttention =
    integrateTurn && integrateTurn.status === "waiting_user"
      ? turnAttention(integrateTurn.turnId, "オーケストレーター", integrateTurn.reason, true, integrateTurn.attempt)
      : null;
  const answerTurn = kind === "direct" ? planTurn : run.degraded === "single_worker" ? null : integrateTurn;
  let answerState: NodeState = "wait";
  if (finished) answerState = "done";
  else if (integrateAttention) answerState = integrateTurn && isNeutralWait(integrateTurn.status, integrateTurn.reason) ? "active" : "warn";
  else if (run.status === "needs_attention" && run.phase === "integrate") answerState = "warn";
  else if (answerTurn && (answerTurn.status === "running" || answerTurn.status === "retrying")) answerState = "active";
  else if (stopped) answerState = "off";
  const remaining = lanes.filter((l) => !["done", "failed", "skipped", "cancelled"].includes(l.status)).length;
  const planManual = planTurn != null && isNeutralWait(planTurn.status, planTurn.reason);
  const integrateManual = integrateTurn != null && isNeutralWait(integrateTurn.status, integrateTurn.reason);
  let pendingLine = "";
  if (!finished && !stopped) {
    if (kind === "pending") pendingLine = "計画の結果を待っています";
    else if (kind === "direct")
      pendingLine = planManual ? "回答は手動待ち" : "オーケストレーターが回答を作成中";
    else if (run.phase === "integrate")
      // 手動待ちは異常停止ではない。本当に止まったとき（needs_attention・要対応の理由）だけ「止まっています」
      pendingLine =
        integrateManual && run.status !== "needs_attention"
          ? "統合は手動待ち（下の手順で回答を貼り付け）"
          : run.status === "needs_attention" || integrateAttention
            ? "統合の途中で止まっています"
            : "ワーカーの結果を統合中";
    else pendingLine = remaining > 0 ? `統合待ち（残り ${remaining} ワーカー）` : "統合待ち";
  } else if (run.status === "cancelled") pendingLine = "中止したため回答はありません";
  else if (run.status === "failed") pendingLine = "回答を作成できませんでした";
  const doneWorkers = run.tasks.filter((t) => t.status === "done").map((t) => t.worker);
  let footLine = "";
  if (kind === "direct") footLine = "オーケストレーターが直接回答";
  else if (run.degraded === "single_worker") footLine = `${workerOf(run, "T1")} の回答をそのまま採用`;
  else if (doneWorkers.length > 0) footLine = `${formatIdRange(doneWorkers)} を統合`;

  // ⑤ 記憶
  const mine = proposals.filter((p) => p.runId === run.id);
  const pending = mine.filter((p) => p.status === "pending").length;
  const memoryVisible = run.memory.length > 0 || mine.length > 0;
  const memoryState: NodeState = pending > 0 ? "active" : mine.length > 0 || finished ? "done" : "wait";

  // 過去 run の要約
  const total = elapsedBetween(run.startedAt, run.finishedAt, now);
  const summaryParts: string[] = [];
  if (kind === "delegate") {
    summaryParts.push(`計画 ${run.tasks.length} タスク`);
    summaryParts.push(missing.length > 0 ? `${counts.done} ワーカー回収・欠落 ${missing.length}` : `${counts.done} ワーカー回収`);
  } else if (kind === "direct") summaryParts.push("直接回答");
  if (run.startedAt != null) summaryParts.push(total);

  return {
    runId: run.id,
    kind,
    status: run.status,
    ask: { state: "done" },
    plan: {
      state: planState,
      rows: run.tasks.map((t) => ({
        id: t.id,
        title: t.title,
        worker: t.worker,
        model: t.model,
        attachments: t.attachments,
        dependsLabel: formatDependsOn(t.dependsOn),
        isReview: t.dependsOn.length > 0 && isReviewTitle(t.title),
        round: t.round ?? 1,
      })),
      concurrency: run.concurrency,
      orchestratorModel: planTurn?.modelUsed ?? planTurn?.model ?? null,
      warnLines,
      activeText: planActive,
      attention: planAttention,
      json: planJson(run),
      manualWait: planManual && planState === "active",
    },
    workers: {
      state: workersState,
      lanes,
      counts,
      recovered,
      windowsLine,
      summary: workersSummary,
      manualWait: workersState === "active" && counts.manual > 0 && counts.running === 0,
    },
    answer: {
      state: answerState,
      text: answer?.text ?? null,
      streaming: !finished && answer != null,
      pendingLine,
      missing,
      footLine,
      elapsed: run.startedAt != null && run.finishedAt != null ? total : "",
      attention: integrateAttention,
      direct: kind === "direct",
      degraded: run.degraded === "single_worker",
      manualWait: answerState === "active" && (kind === "direct" ? planManual : integrateManual),
    },
    memory: { state: memoryState, visible: memoryVisible, pending },
    runAttention: run.status === "needs_attention" ? runAttention(run) : null,
    cancelAt: cancelPlacement(run, planAttention !== null || integrateAttention !== null),
    collapsedSummary: summaryParts.join("・"),
  };
}

/** 添付ファイルの渡し先（指揮＝オーケストレーターは全添付、ワーカーは計画の attachments に挙がったもの） */
export function attachmentTargets(run: RunView, name: string): string[] {
  return ["指揮", ...run.tasks.filter((t) => t.attachments.includes(name)).map((t) => t.worker)];
}

/** スレッド内の run を展開/畳みに振り分ける：最新 run と実行中・予約中・要対応の run だけ展開 */
export function expandedRunIds(runs: readonly RunView[]): Set<string> {
  const out = new Set<string>();
  if (runs.length === 0) return out;
  const sorted = runs.slice().sort((a, b) => a.createdAt - b.createdAt);
  out.add(sorted[sorted.length - 1].id);
  for (const r of sorted) {
    if (r.status === "running" || r.status === "queued" || r.status === "waiting_user" || r.status === "needs_attention") out.add(r.id);
  }
  return out;
}

/** コンポーザーの送信モード：通常送信／予約／満杯（実行中 1＋予約 1。CONTRACT §3.1） */
export function sendMode(runs: readonly RunView[]): "send" | "reserve" | "full" {
  const live = runs.filter((r) => r.status === "running" || r.status === "waiting_user" || r.status === "needs_attention");
  const queued = runs.filter((r) => r.status === "queued");
  if (live.length === 0 && queued.length === 0) return "send";
  if (live.length + queued.length >= 2) return "full";
  return "reserve";
}
