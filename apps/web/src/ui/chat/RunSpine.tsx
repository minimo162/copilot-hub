import { useState, type ReactNode } from "react";
import {
  AppWindow,
  Ban,
  BookOpen,
  CalendarClock,
  Check,
  ChevronRight,
  Clock,
  CornerDownRight,
  FileText,
  Hand,
  LoaderCircle,
  Paperclip,
  RotateCw,
  TriangleAlert,
  Info,
} from "lucide-react";
import type { MemoryProposal, Msg, RunView } from "@hub/contracts";
import { TURN_STEPS } from "@hub/contracts";
import { formatBytes, formatClock } from "../../lib/format";
import { STEP_LABELS } from "../../lib/labels";
import { attachmentTargets, buildSpine, type LaneModel, type NodeState, type SpineModel } from "../../lib/spine";
import { errorText } from "../common/errors";
import { AsyncButton, InlineError, ModelBadge, ModelSwap, Status, Tag, useActions } from "../common/parts";
import { Markdown } from "../common/Markdown";
import { ProposalCard } from "../memory/ProposalCard";
import { Attention } from "./Attention";

const NODE_TEXT: Record<NodeState, string> = {
  done: "完了",
  active: "実行中",
  wait: "待機",
  warn: "要対応",
  bad: "失敗",
  off: "未実施",
};

function Stage({
  n,
  label,
  state,
  meta,
  aside,
  manual,
  children,
}: {
  n: string;
  label: string;
  state: NodeState;
  /** 手動の手順待ち（読み上げを「実行中」ではなく「手動待ち」にする） */
  manual?: boolean;
  meta?: ReactNode;
  aside?: ReactNode;
  children?: ReactNode;
}) {
  return (
    <li className="stage">
      <span className={`node is-${state}`} aria-hidden="true" />
      <div className="stage-body">
        <div className="stage-head">
          <h3 className="stage-label">
            {n} {label}
            <span className="sr">（{manual ? "手動待ち" : NODE_TEXT[state]}）</span>
          </h3>
          {aside ? <span className="stage-aside">{aside}</span> : null}
          {meta ? <span className="stage-meta">{meta}</span> : null}
        </div>
        {children}
      </div>
    </li>
  );
}

function AskStage({ run, spine }: { run: RunView; spine: SpineModel }) {
  const actions = useActions();
  const [error, setError] = useState<string | null>(null);
  return (
    <Stage
      n="①"
      label="窓口"
      state={run.status === "queued" ? "wait" : "done"}
      meta={
        <>
          <span className="mono">{formatClock(run.createdAt)}</span>
          {run.attachments.length > 0 ? <span>添付 {run.attachments.length} 件</span> : null}
          {run.status === "queued" ? (
            <Status tone="idle" icon="clock">
              予約中
            </Status>
          ) : null}
        </>
      }
    >
      <div className="ask">
        <p className="ask-text">{run.text}</p>
        {run.attachments.length > 0 ? (
          <ul className="chips" aria-label="添付ファイル">
            {run.attachments.map(({ name, size }) => (
              <li className="chip" key={name}>
                <span className="chip-main">
                  <FileText aria-hidden="true" />
                  <span className="chip-name">{name}</span>
                  {size > 0 ? <span className="chip-size mono">{formatBytes(size)}</span> : null}
                </span>
                {spine.kind === "delegate" ? (
                  <span className="chip-to">
                    渡し先
                    {attachmentTargets(run, name).map((t) => (
                      <Tag key={t}>{t}</Tag>
                    ))}
                  </span>
                ) : null}
              </li>
            ))}
          </ul>
        ) : null}
        {run.status === "queued" ? (
          <div className="queued-line">
            <CalendarClock aria-hidden="true" />
            <span>実行中の依頼が終わると、この依頼を続けて実行します。</span>
            <AsyncButton
              className="btn sm ghost"
              icon={<Ban aria-hidden="true" />}
              label="予約を取り消す"
              onRun={async () => {
                setError(null);
                try {
                  await actions.cancelRun(run);
                } catch (e) {
                  setError(errorText(e));
                }
              }}
            />
          </div>
        ) : null}
        <InlineError message={error} />
      </div>
    </Stage>
  );
}

function RunAttentionHere({ run, spine, at }: { run: RunView; spine: SpineModel; at: RunView["phase"] }) {
  if (!spine.runAttention) return null;
  const phase = run.phase === "done" ? "integrate" : run.phase;
  if (phase !== at) return null;
  return <Attention run={run} model={spine.runAttention} />;
}

function PlanStage({ run, spine }: { run: RunView; spine: SpineModel }) {
  const p = spine.plan;
  const [jsonOpen, setJsonOpen] = useState(false);
  return (
    <Stage
      n="②"
      label="オーケストレーター：計画"
      state={p.state}
      manual={p.manualWait}
      meta={
        spine.kind === "delegate" ? (
          <>
            <span>
              計画 <b>{p.rows.length}</b> タスク
            </span>
            <span>
              同時上限 <b className="mono">{p.concurrency}</b>
            </span>
            {p.orchestratorModel ? (
              <span className="nw">
                指揮モデル <ModelBadge model={p.orchestratorModel} />
              </span>
            ) : null}
          </>
        ) : null
      }
    >
      {p.warnLines.map((w) => (
        <p className="warn-line" key={w}>
          <TriangleAlert aria-hidden="true" />
          {w}
        </p>
      ))}
      {spine.kind === "pending" && p.activeText ? (
        <p className="pending-line">
          {run.status === "queued" ? (
            <Clock aria-hidden="true" />
          ) : p.manualWait ? (
            <Hand aria-hidden="true" />
          ) : (
            <LoaderCircle className="spin" aria-hidden="true" />
          )}
          {p.activeText}
        </p>
      ) : null}
      {p.rows.length > 0 ? (
        <div className="ledger" role="table" aria-label="計画">
          <div className="lrow head" role="row">
            <span role="columnheader">ID</span>
            <span role="columnheader">タスク</span>
            <span role="columnheader">担当</span>
            <span role="columnheader">モデル</span>
            <span role="columnheader">添付・条件</span>
          </div>
          {p.rows.map((r) => (
            <div className={r.isReview ? "lrow review" : "lrow"} role="row" key={r.id}>
              <span className="lid" role="cell">
                {r.id}
              </span>
              <span className="ltask" role="cell">
                <span>{r.title}</span>
                {r.isReview ? (
                  <span className="kind">
                    <CornerDownRight aria-hidden="true" />
                    レビュー段
                  </span>
                ) : null}
                {r.round > 1 ? <span className="kind">再委譲</span> : null}
              </span>
              <span className="lmeta">
                <span className="lw" role="cell">
                  <Tag>{r.worker}</Tag>
                </span>
                <span className="lm" role="cell">
                  <ModelBadge model={r.model} />
                </span>
                <span className="latt" role="cell">
                  {r.attachments.length > 0 ? (
                    <span className="latt-i">
                      <Paperclip aria-hidden="true" />
                      <span>{r.attachments.join("・")}</span>
                    </span>
                  ) : null}
                  {r.dependsLabel ? (
                    <span className="latt-i">
                      <Clock aria-hidden="true" />
                      <span>{r.dependsLabel}</span>
                    </span>
                  ) : null}
                  {r.attachments.length === 0 && !r.dependsLabel ? <span className="muted">—</span> : null}
                </span>
              </span>
            </div>
          ))}
        </div>
      ) : null}
      {p.json ? (
        <div className="json">
          <button type="button" className="disclose" aria-expanded={jsonOpen} onClick={() => setJsonOpen((v) => !v)}>
            <ChevronRight className={jsonOpen ? "rot" : undefined} aria-hidden="true" />
            計画を JSON で表示
          </button>
          {jsonOpen ? <pre className="code">{p.json}</pre> : null}
        </div>
      ) : null}
      {p.attention ? <Attention run={run} model={p.attention} /> : null}
      {run.mode === null || run.phase === "plan" ? <RunAttentionHere run={run} spine={spine} at="plan" /> : null}
    </Stage>
  );
}

function Lane({ run, lane }: { run: RunView; lane: LaneModel }) {
  return (
    <div className={`lane is-${lane.status}`} role="listitem">
      <span className="l-id">{lane.worker}</span>
      <span className="l-model">{lane.swapped && lane.modelUsed ? <ModelSwap from={lane.model} to={lane.modelUsed} /> : <ModelBadge model={lane.modelUsed ?? lane.model} />}</span>
      <span className="l-task">
        <span className="mono muted">{lane.taskId}</span> {lane.title}
      </span>
      <span className="l-state">
        <Status tone={lane.tone} icon={lane.icon}>
          {lane.label}
        </Status>
        <span className="l-time">{lane.elapsed}</span>
      </span>
      <span className="l-track" role="img" aria-label={lane.trackLabel}>
        {lane.track.map((c, i) => (
          <i key={TURN_STEPS[i]} className={c} />
        ))}
      </span>
      {lane.waitingOn ? <span className="l-note muted">{lane.waitingOn}</span> : null}
      {lane.notes.map((n, i) => (
        <span className={`l-note ${n.tone}`} key={`${n.code}-${i}`}>
          {n.tone === "bad" ? <TriangleAlert aria-hidden="true" /> : n.tone === "idle" ? <Info aria-hidden="true" /> : <RotateCw aria-hidden="true" />}
          <span>
            {n.tone === "warn" && n.code !== "INFO" ? "自動回復：" : ""}
            {n.text}
          </span>
        </span>
      ))}
      {lane.attention ? (
        <div className="l-attn">
          <Attention run={run} model={lane.attention} />
        </div>
      ) : null}
    </div>
  );
}

function WorkersStage({ run, spine }: { run: RunView; spine: SpineModel }) {
  const w = spine.workers;
  const live = run.status !== "done" && run.status !== "cancelled" && run.status !== "failed" && run.phase === "workers";
  return (
    <Stage
      n="③"
      label="並列ワーカー"
      state={w.state}
      manual={w.manualWait}
      meta={
        <>
          {w.summary ? <span>{w.summary}</span> : null}
          {live ? (
            <span>
              同時上限 <b className="mono">{run.concurrency}</b>
            </span>
          ) : w.recovered > 0 ? (
            <span>
              自動回復 <b>{w.recovered}</b>
            </span>
          ) : null}
        </>
      }
    >
      {w.lanes.length === 0 ? (
        <p className="pending-line">
          <Clock aria-hidden="true" />
          計画が決まるとレーンが並びます
        </p>
      ) : (
        <div className="lanes" role="list" aria-label="ワーカー">
          <div className="lane head" aria-hidden="true">
            <span className="l-id">ID</span>
            <span className="l-model">モデル</span>
            <span className="l-task">担当タスク</span>
            <span className="l-state">状態・経過</span>
            <span className="l-track">
              {TURN_STEPS.map((s) => (
                <span key={s}>{STEP_LABELS[s]}</span>
              ))}
            </span>
          </div>
          {w.lanes.map((l) => (
            <Lane run={run} lane={l} key={l.taskId} />
          ))}
        </div>
      )}
      {w.windowsLine ? (
        <p className="lanes-foot">
          <AppWindow aria-hidden="true" />
          {w.windowsLine}
        </p>
      ) : null}
      <RunAttentionHere run={run} spine={spine} at="workers" />
    </Stage>
  );
}

function AnswerStage({ run, spine }: { run: RunView; spine: SpineModel }) {
  const a = spine.answer;
  return (
    <Stage
      n="④"
      label="最終回答"
      state={a.state}
      manual={a.manualWait}
      aside={a.direct ? "オーケストレーターが直接回答" : a.degraded ? "単一ワーカーの回答" : undefined}
    >
      {a.text !== null ? (
        <div className="answer" aria-live={a.streaming ? "polite" : undefined}>
          <Markdown text={a.text} />
          {a.missing.length > 0 ? (
            <ul className="missing">
              {a.missing.map((m) => (
                <li key={m.worker} className="warn-line">
                  <TriangleAlert aria-hidden="true" />
                  <span>
                    <b>欠落</b> {m.worker}：{m.reason}
                  </span>
                </li>
              ))}
            </ul>
          ) : null}
          {run.status === "done" ? (
            <p className="ans-foot">
              <Check aria-hidden="true" />
              <span>{a.footLine}</span>
              {a.elapsed ? <span className="mono">{a.elapsed}</span> : null}
            </p>
          ) : (
            <p className="pending-line">
              <LoaderCircle className="spin" aria-hidden="true" />
              生成中
            </p>
          )}
        </div>
      ) : a.pendingLine ? (
        <p className="pending-line">
          {a.manualWait ? (
            <Hand aria-hidden="true" />
          ) : a.state === "active" ? (
            <LoaderCircle className="spin" aria-hidden="true" />
          ) : run.status === "cancelled" ? (
            <Ban aria-hidden="true" />
          ) : run.status === "failed" ? (
            <TriangleAlert aria-hidden="true" />
          ) : (
            <Clock aria-hidden="true" />
          )}
          {a.pendingLine}
        </p>
      ) : null}
      {a.attention ? <Attention run={run} model={a.attention} /> : null}
      <RunAttentionHere run={run} spine={spine} at="integrate" />
    </Stage>
  );
}

function MemoryStage({ run, spine, proposals, noticeIds }: { run: RunView; spine: SpineModel; proposals: MemoryProposal[]; noticeIds: string[] }) {
  const mine = proposals.filter((p) => p.runId === run.id);
  const [rebased, setRebased] = useState<Record<string, MemoryProposal>>({});
  return (
    <Stage
      n="⑤"
      label="記憶"
      state={spine.memory.state}
      meta={
        spine.memory.pending > 0 ? (
          <span>
            承認待ち <b>{spine.memory.pending}</b>
          </span>
        ) : null
      }
    >
      {run.memory.length > 0 ? (
        <p className="refs">
          <span className="refs-h">
            <BookOpen aria-hidden="true" />
            参照した記憶
          </span>
          {run.memory.map((m) => (
            <span key={m.name}>
              <code>{m.name.replace(/^canonical\//, "")}</code> {m.lines} 行{m.truncated ? "（一部）" : ""}
            </span>
          ))}
        </p>
      ) : null}
      {mine.length > 0 ? (
        <div className="cards">
          {mine.map((p) => (
            <ProposalCard
              key={p.id}
              proposal={rebased[p.id] ?? p}
              notice={rebased[p.id] !== undefined || noticeIds.includes(p.id)}
              onChanged={(np) => setRebased((prev) => ({ ...prev, [p.id]: np }))}
            />
          ))}
        </div>
      ) : run.status === "done" ? (
        <p className="pending-line">記憶の更新提案はありません</p>
      ) : null}
    </Stage>
  );
}

/** run 単位の中止（操作待ちのワーカーだけが止まっている run では、ほかに run 全体の中止の置き場が無いため） */
function RunCancelFoot({ run }: { run: RunView }) {
  const actions = useActions();
  const [error, setError] = useState<string | null>(null);
  return (
    <div className="run-foot">
      <AsyncButton
        className="btn sm ghost"
        icon={<Ban aria-hidden="true" />}
        label="依頼を中止"
        busyLabel="中止中"
        onRun={async () => {
          setError(null);
          try {
            await actions.cancelRun(run);
          } catch (e) {
            setError(errorText(e));
          }
        }}
      />
      <InlineError message={error} />
    </div>
  );
}

/** 1 run ＝ スパイン 1 本 */
export function RunSpine({
  run,
  messages,
  proposals,
  now,
  collapsed,
  noticeIds = [],
}: {
  run: RunView;
  messages: Msg[];
  proposals: MemoryProposal[];
  now: number;
  collapsed: boolean;
  noticeIds?: string[];
}) {
  const spine = buildSpine(run, messages, proposals, now);
  const [expanded, setExpanded] = useState(false);
  const fold = collapsed && !expanded;
  const showProcess = spine.kind !== "direct";
  return (
    <article className={collapsed ? "run past" : "run"} aria-label={`依頼 ${formatClock(run.createdAt)}`}>
      <ol className="spine">
        <AskStage run={run} spine={spine} />
        {fold ? (
          showProcess ? (
            <li className="stage fold">
              <span className="node is-done" aria-hidden="true" />
              <div className="stage-body">
                <button type="button" className="disclose" aria-expanded={false} onClick={() => setExpanded(true)}>
                  <ChevronRight aria-hidden="true" />
                  <span>②③ 過程</span>
                  <span className="muted">{spine.collapsedSummary}</span>
                </button>
              </div>
            </li>
          ) : null
        ) : (
          <>
            {showProcess ? <PlanStage run={run} spine={spine} /> : null}
            {spine.kind === "delegate" ? <WorkersStage run={run} spine={spine} /> : null}
            {spine.kind === "pending" && run.status !== "queued" ? <WorkersStage run={run} spine={spine} /> : null}
          </>
        )}
        {run.status !== "queued" ? <AnswerStage run={run} spine={spine} /> : null}
        {spine.memory.visible ? <MemoryStage run={run} spine={spine} proposals={proposals} noticeIds={noticeIds} /> : null}
      </ol>
      {spine.cancelAt === "foot" ? <RunCancelFoot run={run} /> : null}
      {collapsed && expanded ? (
        <button type="button" className="disclose fold-close" aria-expanded={true} onClick={() => setExpanded(false)}>
          <ChevronRight className="rot" aria-hidden="true" />
          過程を畳む
        </button>
      ) : null}
    </article>
  );
}

/** 読み込み中：骨組みではなく段ラベルだけ先に出す */
export function SpineLoading() {
  return (
    <article className="run loading" aria-busy="true" aria-label="読み込み中">
      <ol className="spine">
        {["① 窓口", "② オーケストレーター：計画", "③ 並列ワーカー", "④ 最終回答"].map((l) => (
          <li className="stage" key={l}>
            <span className="node is-wait" aria-hidden="true" />
            <div className="stage-body">
              <div className="stage-head">
                <span className="stage-label">{l}</span>
              </div>
            </div>
          </li>
        ))}
      </ol>
      <p className="pending-line">
        <LoaderCircle className="spin" aria-hidden="true" />
        スレッドを読み込んでいます
      </p>
    </article>
  );
}
