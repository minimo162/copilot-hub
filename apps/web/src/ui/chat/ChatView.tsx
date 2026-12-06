import { useEffect, useLayoutEffect, useRef, useState } from "react";
import { ArrowDown } from "lucide-react";
import { expandedRunIds } from "../../lib/spine";
import { InlineError, useActions } from "../common/parts";
import type { ChatData } from "../types";
import { Composer, pickedFromDataTransfer } from "./Composer";
import { RunSpine, SpineLoading } from "./RunSpine";

export const EXAMPLE_PROMPTS = [
  "添付の議事録から、決定事項と ToDo を担当・期限つきで表にして",
  "この 3 つの資料の食い違いを洗い出して、確認すべき点を挙げて",
  "来週の定例に向けて、論点と想定問答を整理して",
] as const;

const EMPTY_STEPS = [
  { n: "①", label: "窓口", text: "ここに指示とファイル。送信すると運行表が 1 本始まります。" },
  { n: "②", label: "計画", text: "オーケストレーターが分担を決めます。分けるまでもなければ直接回答します。" },
  { n: "③", label: "並列ワーカー", text: "Copilot のウィンドウを並べて同時に進め、各レーンに進み具合が出ます。" },
  { n: "④", label: "最終回答", text: "結果をまとめた回答です。根拠のワーカーを小さなタグで示します。" },
  { n: "⑤", label: "記憶", text: "覚えておくべきことは提案として出ます。反映するかはあなたが決めます。" },
] as const;

function EmptyState() {
  const actions = useActions();
  return (
    <section className="empty" aria-labelledby="empty-h">
      <h2 id="empty-h" className="empty-h">
        依頼は、上から下へ 1 本の運行表として進みます
      </h2>
      <ol className="spine ghost">
        {EMPTY_STEPS.map((s) => (
          <li className="stage" key={s.n}>
            <span className="node is-wait" aria-hidden="true" />
            <div className="stage-body">
              <div className="stage-head">
                <span className="stage-label">
                  {s.n} {s.label}
                </span>
              </div>
              <p className="empty-text">{s.text}</p>
            </div>
          </li>
        ))}
      </ol>
      <div className="examples">
        <p className="examples-h">例文（押すと入力欄に入ります）</p>
        <ul>
          {EXAMPLE_PROMPTS.map((p) => (
            <li key={p}>
              <button type="button" className="example" onClick={() => actions.setDraft((d) => ({ ...d, text: p }))}>
                {p}
              </button>
            </li>
          ))}
        </ul>
      </div>
    </section>
  );
}

export function ChatView({ chat, now }: { chat: ChatData; now: number }) {
  const actions = useActions();
  const scrollRef = useRef<HTMLDivElement>(null);
  const atBottom = useRef(true);
  const [showJump, setShowJump] = useState(false);
  const [drag, setDrag] = useState(0);
  const runs = chat.data?.runs.slice().sort((a, b) => a.createdAt - b.createdAt) ?? [];
  const expanded = expandedRunIds(runs);
  const contentKey = chat.data
    ? `${chat.data.runs.map((r) => `${r.id}:${r.version}`).join(",")}|${chat.data.messages.map((m) => `${m.id}:${m.revision}`).join(",")}`
    : "";

  // 末尾を読んでいる時だけ追従。それ以外は「新着へ」
  useLayoutEffect(() => {
    const el = scrollRef.current;
    if (!el) return;
    if (atBottom.current) el.scrollTop = el.scrollHeight;
    else if (contentKey) setShowJump(true);
  }, [contentKey]);

  useEffect(() => {
    atBottom.current = true;
    setShowJump(false);
    const el = scrollRef.current;
    if (el) el.scrollTop = el.scrollHeight;
  }, [chat.threadId]);

  return (
    <div
      className="chat"
      onDragEnter={(e) => {
        if (!e.dataTransfer.types.includes("Files")) return;
        e.preventDefault();
        setDrag((n) => n + 1);
      }}
      onDragOver={(e) => {
        if (e.dataTransfer.types.includes("Files")) e.preventDefault();
      }}
      onDragLeave={() => setDrag((n) => Math.max(0, n - 1))}
      onDrop={(e) => {
        e.preventDefault();
        setDrag(0);
        actions.addFiles(pickedFromDataTransfer(e.dataTransfer));
      }}
    >
      <div
        className="scroll"
        ref={scrollRef}
        data-shot-scroll=""
        onScroll={(e) => {
          const el = e.currentTarget;
          const near = el.scrollHeight - el.scrollTop - el.clientHeight < 48;
          atBottom.current = near;
          if (near) setShowJump(false);
        }}
      >
        <div className="col">
          {chat.loading && !chat.data ? <SpineLoading /> : null}
          <InlineError message={chat.loadError} />
          {!chat.loading && runs.length === 0 && !chat.loadError ? <EmptyState /> : null}
          {chat.data
            ? runs.map((r) => (
                <RunSpine
                  key={r.id}
                  run={r}
                  messages={chat.data?.messages ?? []}
                  proposals={chat.data?.proposals ?? []}
                  now={now}
                  collapsed={!expanded.has(r.id)}
                  noticeIds={chat.data?.noticeIds}
                />
              ))
            : null}
        </div>
      </div>
      <div className="dock">
        {showJump ? (
          <button
            type="button"
            className="jump"
            onClick={() => {
              const el = scrollRef.current;
              if (el) el.scrollTo({ top: el.scrollHeight, behavior: "smooth" });
              setShowJump(false);
            }}
          >
            <ArrowDown aria-hidden="true" />
            新着へ
          </button>
        ) : null}
        <div className="col">
          <Composer draft={chat.draft} runs={runs} sending={chat.sending} sendError={chat.sendError} dropActive={drag > 0} />
        </div>
      </div>
    </div>
  );
}
