import { useState } from "react";
import { Check, Clock, Database, Info, Pencil, TriangleAlert, Undo2, X, Ban } from "lucide-react";
import type { MemoryDecisionInput, MemoryProposal } from "@hub/contracts";
import { diffCounts, diffRows, splitMemoryLine } from "../../lib/diff";
import { formatDateTime } from "../../lib/format";
import { AsyncButton, BusyGroup, InlineError, useActions, useGroupBusy } from "../common/parts";

type EditItem = NonNullable<MemoryDecisionInput["items"]>[number];

function DiffView({ proposal }: { proposal: MemoryProposal }) {
  const rows = diffRows(proposal.diff, 1);
  if (rows.length === 0) return null;
  return (
    <div className="diff" role="group" aria-label={`${proposal.target} の変更行`}>
      {rows.map((r, i) =>
        r.kind === "gap" ? (
          <div key={i} className="diff-gap">
            … {r.count} 行 変更なし
          </div>
        ) : (
          <div key={i} className={`drow diff-${r.kind}`}>
            <span className="dsign" aria-label={r.kind === "add" ? "追加" : r.kind === "del" ? "削除" : "変更なし"}>
              {r.kind === "add" ? "+" : r.kind === "del" ? "−" : ""}
            </span>
            <DiffLine text={r.text} />
          </div>
        ),
      )}
    </div>
  );
}

/** 準拠行（`- YYYY-MM-DD 【分類】本文`）は台帳と同じ「日付｜【分類】｜本文」に分解。非準拠行は原文のまま */
function DiffLine({ text }: { text: string }) {
  const e = splitMemoryLine(text);
  if (!e) return <span className="draw">{text === "" ? " " : text}</span>;
  return (
    <span className="dentry">
      <span className="mdate">{e.date}</span>
      <span className="mcat">【{e.category}】</span>
      <span className="dtext">{e.text}</span>
    </span>
  );
}

/** 記憶の更新提案（ファイル単位のカード。本人の判断を要する対象にだけカードを使う）。承認／修正／却下は 1 つの busy を共有 */
export function ProposalCard(props: { proposal: MemoryProposal; notice?: boolean; onChanged?: (p: MemoryProposal) => void }) {
  return (
    <BusyGroup>
      <ProposalCardBody {...props} />
    </BusyGroup>
  );
}

function ProposalCardBody({
  proposal,
  notice,
  onChanged,
}: {
  proposal: MemoryProposal;
  /** 409 DIFF_CHANGED で載せ替えた直後なら true */
  notice?: boolean;
  onChanged?: (p: MemoryProposal) => void;
}) {
  const actions = useActions();
  const groupBusy = useGroupBusy();
  const [editing, setEditing] = useState(false);
  const [edits, setEdits] = useState<Record<number, EditItem>>({});
  const [error, setError] = useState<string | null>(null);
  const [rebased, setRebased] = useState(notice ?? false);
  const counts = diffCounts(proposal.diff);
  const titleId = `pc-${proposal.id}`;
  const invalidEdit = Object.values(edits).some((e) => !e.removed && e.line.trim() === "");

  if (proposal.status !== "pending") {
    const approved = proposal.status === "approved";
    return (
      <p className={approved ? "decided ok" : "decided"}>
        {approved ? <Check aria-hidden="true" /> : <Ban aria-hidden="true" />}
        <span>{approved ? "反映済み" : "却下済み"}</span>
        {proposal.decidedAt ? <span className="mono">{formatDateTime(proposal.decidedAt)}</span> : null}
        <code>{proposal.target}</code>
        <span className="muted">
          追加 {counts.added} 行{counts.removed > 0 ? `・削除 ${counts.removed} 行` : ""}
        </span>
      </p>
    );
  }

  const decide = async (decision: "approve" | "reject") => {
    setError(null);
    const items = Object.values(edits);
    const outcome = await actions.decideProposal(proposal, decision, decision === "approve" && items.length > 0 ? items : undefined);
    switch (outcome.kind) {
      case "ok":
        setEditing(false);
        setEdits({});
        return;
      case "changed":
        setRebased(true);
        setEdits({});
        setEditing(false);
        onChanged?.(outcome.proposal);
        return;
      case "closed":
        setError("この提案はすでに処理済みです。最新の状態を読み込みました。");
        return;
      case "error":
        setError(outcome.message);
        return;
    }
  };

  const setItem = (index: number, patch: Partial<EditItem>, baseLine: string) =>
    setEdits((prev) => {
      const cur: EditItem = prev[index] ?? { index, line: baseLine };
      return { ...prev, [index]: { ...cur, ...patch } };
    });

  return (
    <section className="card" aria-labelledby={titleId}>
      <div className="card-head">
        <h4 className="card-title" id={titleId}>
          <Database aria-hidden="true" />
          記憶の更新提案
        </h4>
        <span className="st idle sm">
          <Clock aria-hidden="true" />
          <span>承認待ち</span>
        </span>
      </div>
      <p className="card-meta">
        <span>
          対象 <code>{proposal.target}</code>
        </span>
        {counts.added + counts.removed > 0 ? <span>追加 {counts.added} 行</span> : <span>反映できる変更なし</span>}
        {counts.removed > 0 ? <span>削除 {counts.removed} 行</span> : null}
        {proposal.items.some((i) => i.conflict) ? <span className="warn-t">要確認 {proposal.items.filter((i) => i.conflict).length} 件</span> : null}
        {proposal.source === "manual" ? <span>手動編集</span> : null}
      </p>
      {rebased ? (
        <p className="rebased" role="status">
          <Info aria-hidden="true" />
          正本が変わったため差分を更新しました。内容を確かめてから承認してください。
        </p>
      ) : null}
      <DiffView proposal={proposal} />
      {proposal.items.length > 0 ? (
        <ul className="pitems">
          {proposal.items.map((item) => {
            const edit = edits[item.index];
            const removed = edit?.removed === true;
            return (
              <li key={item.index} className={item.conflict ? "pitem conflict" : "pitem"}>
                {item.conflict ? (
                  <p className="pitem-warn">
                    <TriangleAlert aria-hidden="true" />
                    <span>
                      {item.conflictReason ?? "更新対象の行を 1 行に特定できないため、この項目は反映されません。"}
                      {edit?.op === "add" ? "（追加に変更済み）" : ""}
                      {removed ? "（外しました）" : ""}
                    </span>
                  </p>
                ) : null}
                {editing && !removed ? (
                  <input
                    className="pitem-input"
                    readOnly={groupBusy}
                    aria-label={`項目 ${item.index + 1} の行`}
                    value={edit?.line ?? item.line}
                    maxLength={300}
                    onChange={(e) => setItem(item.index, { line: e.target.value }, item.line)}
                  />
                ) : null}
                <p className="pitem-why">
                  <span className="why-label">理由</span>
                  <span className="cat">【{item.category}】</span>
                  {item.reason || "（記載なし）"}
                </p>
                {item.conflict && !removed && edit?.op !== "add" ? (
                  <div className="actions tight">
                    <button type="button" className="btn sm" disabled={groupBusy} onClick={() => setItem(item.index, { op: "add" }, item.line)}>
                      追加に変更
                    </button>
                    <button type="button" className="btn sm ghost" disabled={groupBusy} onClick={() => setItem(item.index, { removed: true }, item.line)}>
                      この項目を外す
                    </button>
                  </div>
                ) : null}
              </li>
            );
          })}
        </ul>
      ) : null}
      <div className="actions">
        <AsyncButton className="btn strong" icon={<Check aria-hidden="true" />} label="承認して反映" busyLabel="反映中" disabled={invalidEdit} onRun={() => decide("approve")} />
        {proposal.items.length > 0 ? (
          editing ? (
            <button type="button" className="btn" disabled={groupBusy} onClick={() => { setEditing(false); setEdits({}); }}>
              <Undo2 aria-hidden="true" />
              修正をやめる
            </button>
          ) : (
            <button type="button" className="btn" disabled={groupBusy} onClick={() => setEditing(true)}>
              <Pencil aria-hidden="true" />
              修正
            </button>
          )
        ) : null}
        <AsyncButton className="btn ghost" icon={<X aria-hidden="true" />} label="却下" onRun={() => decide("reject")} />
      </div>
      <InlineError message={invalidEdit ? "空の行は反映できません。内容を入力するか、項目を外してください。" : error} />
      <p className="note">承認時に正本の変更有無を再確認し、旧版は archive に退避します。</p>
    </section>
  );
}
