import { useEffect, useState } from "react";
import { Ban, ChevronRight, ClipboardPaste, Copy, Hand, Plug, RotateCw, TriangleAlert, Check } from "lucide-react";
import type { RunView } from "@hub/contracts";
import type { AttentionAction, AttentionModel, ManualTarget } from "../../lib/spine";
import { AsyncButton, BusyGroup, InlineError, useActions } from "../common/parts";
import { HubApiError } from "../../runtime/api";
import { NEUTRAL_REASONS, apiErrorText } from "../../lib/labels";

function errText(e: unknown): string {
  if (e instanceof HubApiError) return apiErrorText(e.code);
  return e instanceof Error ? e.message : String(e);
}

function ActionButton({ run, model, action, onError }: { run: RunView; model: AttentionModel; action: AttentionAction; onError: (m: string | null) => void }) {
  const actions = useActions();
  const go = async (fn: () => Promise<void>) => {
    onError(null);
    try {
      await fn();
    } catch (e) {
      onError(errText(e));
    }
  };
  switch (action.kind) {
    case "reconnect":
      return (
        <AsyncButton
          className="btn strong"
          icon={<Plug aria-hidden="true" />}
          label={action.label}
          busyLabel="接続中"
          onRun={() => go(() => actions.reconnect(run, model.turnId))}
        />
      );
    case "cancel":
      return (
        <AsyncButton
          className="btn ghost"
          icon={<Ban aria-hidden="true" />}
          label={action.label}
          busyLabel="中止中"
          onRun={() => go(() => actions.cancelRun(run))}
        />
      );
    case "decision": {
      const icon = action.decision === "retry" ? <RotateCw aria-hidden="true" /> : action.decision === "abandon" ? <Ban aria-hidden="true" /> : <ChevronRight aria-hidden="true" />;
      return (
        <AsyncButton
          className={action.strong ? "btn strong" : action.decision === "abandon" ? "btn ghost" : "btn"}
          icon={icon}
          label={action.label}
          onRun={() => go(() => actions.decide(run, model.turnId, action.decision))}
        />
      );
    }
  }
}

/**
 * 要対応：理由（平文＋コード）と、その場で押せる操作（API が受け付けるものだけ）。
 * 操作群と手動の確定は 1 つの busy を共有し、通信中は群全体を無効にする。
 */
export function Attention({ run, model }: { run: RunView; model: AttentionModel }) {
  return (
    <BusyGroup>
      <AttentionBody run={run} model={model} />
    </BusyGroup>
  );
}

function AttentionBody({ run, model }: { run: RunView; model: AttentionModel }) {
  const [error, setError] = useState<string | null>(null);
  // 自動操作 OFF（MANUAL）・計画修復の手動送信は異常ではないため info・中立の調子で出す
  const manualOnly = model.manual !== null && NEUTRAL_REASONS.has(model.code);
  // needs_attention で止まった失敗ワーカー：理由は注記行に出ているので、手動続行の入口だけ置く
  const entryOnly = model.text === "" && model.actions.length === 0;
  const [manualOpen, setManualOpen] = useState(false);
  const neutral = manualOnly || entryOnly;
  return (
    <div
      className={entryOnly ? (manualOpen ? "attn neutral entry open" : "attn neutral entry") : neutral ? "attn neutral" : "attn"}
      role="group"
      aria-label={manualOnly || entryOnly ? `${model.who} を手動で進める` : `${model.who} の要対応`}
    >
      {model.text ? (
        <p className="attn-line">
          {manualOnly ? <Hand aria-hidden="true" /> : <TriangleAlert aria-hidden="true" />}
          <span>
            <strong>{manualOnly ? "手動で進めます" : "要対応"}</strong>
            {model.text}
            {model.code && !manualOnly ? <code className="attn-code">{model.code}</code> : null}
          </span>
        </p>
      ) : null}
      {manualOnly && model.manual ? <ManualSteps key={model.manual.key} run={run} target={model.manual} /> : null}
      {model.actions.length > 0 || (model.manual && !manualOnly) ? (
        <div className={entryOnly ? "actions tight" : "actions"}>
          {model.actions.map((a) => (
            <ActionButton key={a.kind === "decision" ? a.decision : a.kind} run={run} model={model} action={a} onError={setError} />
          ))}
          {model.manual && !manualOnly ? (
            <button type="button" className="btn link" aria-expanded={manualOpen} onClick={() => setManualOpen((v) => !v)}>
              <ChevronRight className={manualOpen ? "rot" : undefined} aria-hidden="true" />
              手動で進める
            </button>
          ) : null}
        </div>
      ) : null}
      <InlineError message={error} />
      {model.manual && manualOpen && !manualOnly ? <ManualSteps key={model.manual.key} run={run} target={model.manual} /> : null}
    </div>
  );
}

/**
 * 手動フォールバック：その場の 3 手順（モーダルにしない。CONTRACT §3.7）。
 * プロンプトと添付ファイル名は常に GET …/prompt の最新を正とする（run.attachments は使わない）。
 * 親は ManualTarget.key（turn・理由・試行回数）を key にして、turn が差し替わったら作り直す。
 */
export function ManualSteps({ run, target }: { run: RunView; target: ManualTarget }) {
  const actions = useActions();
  const runId = run.id;
  const turnId = target.turnId;
  const [prompt, setPrompt] = useState<string | null>(null);
  const [files, setFiles] = useState<string[] | null>(null);
  const [filesError, setFilesError] = useState(false);
  const [copied, setCopied] = useState(false);
  const [answer, setAnswer] = useState("");
  const [error, setError] = useState<string | null>(null);

  // 添付するファイル名は手順 2 に出すため、表示した時点でサーバーから取る
  useEffect(() => {
    let alive = true;
    actions
      .loadPrompt(runId, turnId)
      .then((r) => {
        if (!alive) return;
        setFiles(r.attachments);
        setFilesError(false);
      })
      .catch(() => {
        if (alive) setFilesError(true);
      });
    return () => {
      alive = false;
    };
  }, [actions, runId, turnId]);

  const copy = async () => {
    setError(null);
    try {
      // 毎回最新を取り直す（計画修復の依頼などへ差し替わっていても古いプロンプトを渡さない）
      const r = await actions.loadPrompt(runId, turnId);
      setPrompt(r.prompt);
      setFiles(r.attachments);
      setFilesError(false);
      try {
        await navigator.clipboard.writeText(r.prompt);
        setCopied(true);
      } catch {
        setCopied(false);
        setError("クリップボードに書き込めませんでした。下の欄を選択してコピーしてください。");
      }
    } catch (e) {
      setCopied(false);
      setError(errText(e));
    }
  };

  const step2 = target.sameChat
    ? "計画を送ったのと同じ Copilot のチャットに貼り付けて送信"
    : "Copilot の新しいチャットに貼り付けて送信";

  return (
    <div className="manual-wrap">
      <ol className="manual" aria-label="手動で進める手順">
        <li>
          <span className="manual-n">1</span>
          <div className="manual-body">
            <p className="manual-title">プロンプトをコピー</p>
            <div className="actions tight">
              <AsyncButton
                className="btn"
                icon={copied ? <Check aria-hidden="true" /> : <Copy aria-hidden="true" />}
                label={copied ? "もう一度コピー" : "プロンプトをコピー"}
                busyLabel="取得中"
                ungrouped
                onRun={copy}
              />
              {copied ? (
                <span className="st ok sm" role="status">
                  <Check aria-hidden="true" />
                  <span>コピーしました</span>
                </span>
              ) : null}
            </div>
            {prompt !== null ? <textarea className="manual-prompt" readOnly value={prompt} rows={4} aria-label="プロンプト全文" /> : null}
          </div>
        </li>
        <li>
          <span className="manual-n">2</span>
          <div className="manual-body">
            <p className="manual-title">{step2}</p>
            {files === null ? (
              <p className="manual-note">{filesError ? "添付の有無を確認できませんでした。「プロンプトをコピー」で取り直します。" : "添付するファイルを確認しています…"}</p>
            ) : files.length > 0 ? (
              <p className="manual-note">
                添付するファイル：
                {files.map((f, i) => (
                  <span key={f}>
                    {i > 0 ? "、" : ""}
                    <code>{f}</code>
                  </span>
                ))}
              </p>
            ) : (
              <p className="manual-note">添付するファイルはありません。</p>
            )}
          </div>
        </li>
        <li>
          <span className="manual-n">3</span>
          <div className="manual-body">
            <label className="manual-title" htmlFor={`manual-${run.id}-${turnId}`}>
              回答を貼り付けて確定
            </label>
            <textarea
              id={`manual-${run.id}-${turnId}`}
              className="manual-answer"
              rows={4}
              value={answer}
              placeholder="Copilot の回答全文を貼り付け"
              onChange={(e) => setAnswer(e.target.value)}
            />
            <div className="actions tight">
              <AsyncButton
                className="btn strong"
                icon={<ClipboardPaste aria-hidden="true" />}
                label="確定"
                busyLabel="確定中"
                disabled={answer.trim() === ""}
                onRun={async () => {
                  setError(null);
                  try {
                    await actions.submitManual(run, turnId, answer);
                    setAnswer("");
                  } catch (e) {
                    setError(errText(e));
                  }
                }}
              />
            </div>
          </div>
        </li>
      </ol>
      <InlineError message={error} />
    </div>
  );
}
