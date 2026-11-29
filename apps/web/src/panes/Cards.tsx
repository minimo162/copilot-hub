import { api } from "../runtime/api";
import { label } from "../runtime/labels";
import { useState, useRef } from "react";
import { Copy, Terminal, Check } from "lucide-react";
import type { Run, Approval } from "@hub/contracts";
import type { Proposal, Conflict } from "@hub/contracts";
import { roles } from "../chat/Conversation";
export type Act = (path: string, body?: unknown) => Promise<void>;
export function Manual({ r, act }: { r: Omit<Run, "prompt">; act: Act }) {
  const [text, set] = useState(""),
    [copied, copy] = useState(false),
    [copyError, setCopyError] = useState("");
  const base = { version: r.version, stage: r.stage };
  return (
    <article className="card">
      <small>
        {roles[r.stage]} · {label(r.reason)}
      </small>
      <h3>回答を取り込む</h3>
      <button
        onClick={async () => {
          try {
            const { prompt } = await api<{ prompt: string }>(
              "/runs/" +
                r.id +
                "/prompt?version=" +
                r.version +
                "&stage=" +
                encodeURIComponent(r.stage),
            );
            await navigator.clipboard.writeText(prompt);
            copy(true);
            setCopyError("");
          } catch (e) {
            setCopyError(label((e as Error).message));
          }
        }}
      >
        {copied ? <Check /> : <Copy />}依頼をコピー
      </button>
      {copyError && <small role="alert">{copyError}</small>}
      <textarea
        aria-label="最終回答"
        value={text}
        placeholder="Copilot の最終回答を貼り付け…"
        onChange={(e) => set(e.target.value)}
      />
      <div className="actions">
        <button
          className="primary"
          disabled={!text.trim()}
          onClick={() =>
            void act("/runs/" + r.id + "/manual-response", { ...base, text })
          }
        >
          回答を確定
        </button>
        <button onClick={() => void act("/runs/" + r.id + "/resume", base)}>
          送信状況を確認して再開
        </button>
        {r.status === "needs_attention" && (
          <button onClick={() => void act("/runs/" + r.id + "/discard", base)}>
            確認済みとして終了（破棄）
          </button>
        )}
      </div>
    </article>
  );
}
export function ApprovalCard({ a, act }: { a: Approval; act: Act }) {
  const [edit, setEdit] = useState(false),
    [args, setArgs] = useState(JSON.stringify(a.tool.args, null, 2)),
    [err, setErr] = useState("");
  const lock = useRef(false),
    [pending, setPending] = useState(false);
  async function send(path: string, body: unknown) {
    if (lock.current) return;
    lock.current = true;
    setPending(true);
    try {
      await act(path, body);
    } finally {
      setPending(false);
      lock.current = false;
    }
  }
  function decide(decision: string) {
    try {
      const tool =
        decision === "revise"
          ? { name: a.tool.name, args: JSON.parse(args) }
          : undefined;
      void send("/approvals/" + a.id + "/decision", {
        decision,
        tool,
        expectedHash: a.expectedHash,
        version: a.version,
      });
      setEdit(false);
    } catch {
      setErr("JSON の形式を確認してください");
    }
  }
  return (
    <details className="card" open={a.status === "waiting_user"}>
      <summary>
        <Terminal size={15} /> {a.tool.name} · {label(a.status)}
      </summary>
      <p>実行者 {a.executor || "未設定"} ／ 通常 1〜5 分</p>
      <pre>
        {Object.entries(a.tool.args)
          .map(
            ([key, value]) =>
              ((
                ({
                  channelKey: "チャネル",
                  recipientKey: "宛先",
                  listKey: "リスト",
                  subject: "件名",
                  title: "タイトル",
                  text: "本文",
                }) as Record<string, string>
              )[key] ?? key) +
              "\n" +
              value,
          )
          .join("\n\n")}
      </pre>
      {a.result && <pre>{label(a.result)}</pre>}
      {a.status === "needs_attention" && (
        <>
          <button
            disabled={pending}
            onClick={() => void send("/approvals/" + a.id + "/recheck", {})}
          >
            {a.submitted ? "同じ要求を照会" : "承認済み要求を再開"}
          </button>
          <button disabled={pending} onClick={() => decide("discard")}>
            確認済みとして終了（破棄）
          </button>
        </>
      )}
      {a.status === "waiting_user" && (
        <>
          {edit && (
            <textarea
              aria-label="修正した引数"
              value={args}
              onChange={(e) => setArgs(e.target.value)}
            />
          )}
          <small>{err}</small>
          <div className="actions">
            <button
              disabled={pending}
              className="primary"
              onClick={() => decide(edit ? "revise" : "approve")}
            >
              {edit ? "修正案を保存" : "この内容で実行"}
            </button>
            <button disabled={pending} onClick={() => setEdit(!edit)}>
              修正
            </button>
            <button disabled={pending} onClick={() => decide("reject")}>
              却下
            </button>
          </div>
        </>
      )}
    </details>
  );
}
export function DiffCard({
  item,
  act,
}: {
  item: Proposal | Conflict;
  act: Act;
}) {
  const conflict = "etag" in item;
  function choose(d: string) {
    void act(
      conflict
        ? "/sync/conflicts/" + item.id + "/resolve"
        : "/memory/proposals/" + item.id + "/decision",
      conflict
        ? { choice: d, expectedHash: item.expectedHash, etag: item.etag }
        : { decision: d, expectedHash: item.expectedHash },
    );
  }
  return (
    <div className="diff">
      <h4>
        {conflict
          ? item.remoteDeleted
            ? "共有先で削除されました"
            : item.localMissing
              ? "共有先の新しい正本"
              : "同期の競合"
          : "正本の変更案"}
      </h4>
      {item.diff.flatMap((p, i) =>
        p.value
          .replace(/\n$/, "")
          .split("\n")
          .map((s, j) => (
            <pre
              key={i + "/" + j}
              className={p.added ? "added" : p.removed ? "removed" : ""}
            >
              {p.added ? "+ " : p.removed ? "− " : "  "}
              {s}
            </pre>
          )),
      )}
      <div className="actions">
        <button onClick={() => choose(conflict ? "local" : "approve")}>
          {conflict
            ? item.localMissing
              ? "取り込まない"
              : "端末版を採用"
            : "承認"}
        </button>
        <button onClick={() => choose(conflict ? "remote" : "reject")}>
          {conflict
            ? item.remoteDeleted
              ? "端末版も削除"
              : "共有版を採用"
            : "却下"}
        </button>
      </div>
    </div>
  );
}
