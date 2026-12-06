import { useId, useRef, useState } from "react";
import { FileText, LoaderCircle, Paperclip, Send, Square, TriangleAlert, X, CalendarClock } from "lucide-react";
import { CONCURRENCY_VALUES, MODEL_PREFERENCES, type ModelPreference, type RunView } from "@hub/contracts";
import { acceptAttribute, acceptedKinds, attachLimitText } from "../../lib/attach";
import { formatBytes } from "../../lib/format";
import { MODEL_PREFERENCE_LABELS } from "../../lib/labels";
import { sendMode } from "../../lib/spine";
import { errorText } from "../common/errors";
import { AsyncButton, InlineError, useActions } from "../common/parts";
import type { DraftState, PickedFile } from "../types";

/** 本文が空で添付だけあるときに出す定型指示（CONTRACT §4） */
export const TEMPLATE_PROMPTS = ["要約して", "論点を整理して", "議事録にして"] as const;

export function pickedFromFileList(list: FileList | null): PickedFile[] {
  if (!list) return [];
  return Array.from(list).map((f) => ({ name: f.name, size: f.size, isDirectory: false, file: f }));
}

export function pickedFromDataTransfer(dt: DataTransfer): PickedFile[] {
  const out: PickedFile[] = [];
  for (const item of Array.from(dt.items)) {
    if (item.kind !== "file") continue;
    const entry = typeof item.webkitGetAsEntry === "function" ? item.webkitGetAsEntry() : null;
    const file = item.getAsFile();
    if (entry?.isDirectory) out.push({ name: entry.name, size: 0, isDirectory: true, file: null });
    else if (file) out.push({ name: file.name, size: file.size, isDirectory: false, file });
  }
  return out;
}

export function Composer({
  draft,
  runs,
  sending,
  sendError,
  dropActive,
}: {
  draft: DraftState;
  runs: RunView[];
  sending: boolean;
  sendError: string | null;
  dropActive: boolean;
}) {
  const actions = useActions();
  const fileRef = useRef<HTMLInputElement>(null);
  const textId = useId();
  const hintId = useId();
  const [stopError, setStopError] = useState<string | null>(null);
  const mode = sendMode(runs);
  const liveRun = runs.find((r) => r.status === "running" || r.status === "waiting_user" || r.status === "needs_attention") ?? null;
  const uploading = draft.items.some((i) => i.state === "uploading");
  const readyCount = draft.items.filter((i) => i.state === "ready").length;
  const empty = draft.text.trim() === "";
  const canSend = !empty && !uploading && mode !== "full" && !sending;

  let blocker = "";
  if (mode === "full") blocker = "実行中 1 件と予約 1 件で埋まっています。終わると送信できます。";
  else if (uploading) blocker = "添付のアップロードが終わると送信できます。";

  const submit = () => {
    if (!canSend) return;
    void actions.send();
  };

  return (
    <form
      className={dropActive ? "composer drop" : "composer"}
      aria-label="指示の入力"
      onSubmit={(e) => {
        e.preventDefault();
        submit();
      }}
    >
      <div className="tray">
        <button type="button" className="btn icon quiet" aria-label="ファイルを添付" onClick={() => fileRef.current?.click()}>
          <Paperclip aria-hidden="true" />
        </button>
        <span className="tray-hint">{dropActive ? "ここにドロップして添付" : "ファイルをドロップ、または選択"}</span>
        <span className="tray-limit" title={`対応形式：${acceptedKinds()}`}>
          {attachLimitText()}
        </span>
        <input
          ref={fileRef}
          type="file"
          multiple
          hidden
          accept={acceptAttribute()}
          onChange={(e) => {
            actions.addFiles(pickedFromFileList(e.target.files));
            e.target.value = "";
          }}
        />
      </div>
      {draft.items.length > 0 ? (
        <ul className="dchips" aria-label="添付するファイル" aria-live="polite">
          {draft.items.map((it) => {
            const bad = it.state === "rejected" || it.state === "failed";
            return (
              <li key={it.key} className={bad ? "dchip bad" : "dchip"}>
                <span className="chip-main">
                  {bad ? <TriangleAlert aria-hidden="true" /> : it.state === "uploading" ? <LoaderCircle className="spin" aria-hidden="true" /> : <FileText aria-hidden="true" />}
                  <span className="dchip-name">{it.name}</span>
                </span>
                {it.size > 0 ? <span className="dchip-size">{formatBytes(it.size)}</span> : null}
                {it.state === "uploading" ? <span className="dchip-state">送信中</span> : null}
                {bad && it.reason ? <span className="dchip-why">{it.state === "rejected" ? "除外：" : "失敗："}{it.reason}</span> : null}
                <button type="button" className="dchip-x" aria-label={`${it.name} を${bad ? "一覧から消す" : "外す"}`} onClick={() => actions.removeDraftItem(it.key)}>
                  <X aria-hidden="true" />
                </button>
              </li>
            );
          })}
        </ul>
      ) : null}
      <label className="sr" htmlFor={textId}>
        指示
      </label>
      <textarea
        id={textId}
        rows={2}
        value={draft.text}
        placeholder="指示を入力（ファイルだけでは送信できません）"
        aria-describedby={hintId}
        onChange={(e) => {
          const text = e.target.value;
          actions.setDraft((d) => ({ ...d, text }));
        }}
        onKeyDown={(e) => {
          if (e.key !== "Enter" || e.shiftKey) return;
          // IME 変換確定の Enter では送信しない
          if (e.nativeEvent.isComposing || e.keyCode === 229) return;
          e.preventDefault();
          submit();
        }}
      />
      {empty && readyCount > 0 ? (
        <p className="templates">
          <span>指示の例</span>
          {TEMPLATE_PROMPTS.map((t) => (
            <button type="button" className="tlink" key={t} onClick={() => actions.setDraft((d) => ({ ...d, text: t }))}>
              {t}
            </button>
          ))}
        </p>
      ) : null}
      <div className="cbar">
        <div className="opt" role="group" aria-label="同時上限">
          <span>同時上限</span>
          <div className="seg">
            {CONCURRENCY_VALUES.map((n) => (
              <button
                type="button"
                key={n}
                aria-pressed={draft.concurrency === n}
                onClick={() => actions.setDraft((d) => ({ ...d, concurrency: n }))}
              >
                {n}
              </button>
            ))}
          </div>
        </div>
        <label className="opt">
          <span>モデル指定</span>
          <select
            className="pick"
            value={draft.modelPreference}
            onChange={(e) => {
              const v = e.target.value as ModelPreference;
              actions.setDraft((d) => ({ ...d, modelPreference: v }));
            }}
          >
            {MODEL_PREFERENCES.map((m) => (
              <option key={m} value={m}>
                {MODEL_PREFERENCE_LABELS[m]}
              </option>
            ))}
          </select>
        </label>
        <span className="send">
          {liveRun ? (
            <AsyncButton
              className="btn stop"
              icon={<Square aria-hidden="true" />}
              label="中止"
              busyLabel="中止中"
              onRun={async () => {
                setStopError(null);
                try {
                  await actions.cancelRun(liveRun);
                } catch (e) {
                  setStopError(`中止できませんでした：${errorText(e)}`);
                }
              }}
            />
          ) : null}
          <button type="submit" className={canSend ? "btn primary" : "btn"} disabled={!canSend} aria-describedby={hintId}>
            {sending ? <LoaderCircle className="spin" aria-hidden="true" /> : mode === "reserve" ? <CalendarClock aria-hidden="true" /> : <Send aria-hidden="true" />}
            {mode === "reserve" ? "予約" : "送信"}
          </button>
        </span>
      </div>
      <p className="khint" id={hintId}>
        {blocker || (mode === "reserve" ? "実行中の依頼のあとに続けて実行します（予約は 1 件まで）。" : "Enter で送信・Shift+Enter で改行")}
      </p>
      <InlineError message={sendError} />
      <InlineError message={stopError} />
    </form>
  );
}
