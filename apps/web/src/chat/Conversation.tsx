import {
  AssistantRuntimeProvider,
  ThreadPrimitive,
  MessagePrimitive,
  useExternalStoreRuntime,
  useMessage,
  type ThreadMessageLike,
} from "@assistant-ui/react";
import remarkGfm from "remark-gfm";
import Markdown from "react-markdown";
import {
  ArrowUp,
  Copy,
  Square,
  Layers,
  ArrowDown,
  CornerDownLeft,
} from "lucide-react";
import { useState, useRef, useLayoutEffect, type ReactNode } from "react";
import type { Msg } from "@hub/contracts";
export const roles: Record<string, string> = {
  single: "アシスタント",
  plan: "司令",
  implement: "実装",
  review: "レビュー",
  decide: "採否",
  revise: "修正",
};
const convert = (m: Msg): ThreadMessageLike => ({
  id: m.id,
  role: m.role,
  content: m.text,
  metadata: { custom: { role: m.label } },
});
function Message() {
  const m = useMessage(),
    label = String(m.metadata.custom?.role ?? "");
  return (
    <MessagePrimitive.Root className={"message " + m.role}>
      <header>
        <i>{m.role === "user" ? "Y" : "C"}</i>
        <b>{roles[label] ?? label}</b>
      </header>
      <MessagePrimitive.Parts
        components={{
          Text: ({ text }) => (
            <Markdown
              remarkPlugins={[remarkGfm]}
              skipHtml
              urlTransform={(s) => (/^https?:\/\//i.test(s) ? s : "")}
              components={{
                img: () => null,
                a: ({ href, children }) =>
                  href ? (
                    <a href={href} target="_blank" rel="noreferrer">
                      {children}
                    </a>
                  ) : (
                    <>{children}</>
                  ),
                pre: ({ children }) => (
                  <section className="code">
                    <button
                      aria-label="コードをコピー"
                      onClick={(e) =>
                        void navigator.clipboard.writeText(
                          e.currentTarget.nextElementSibling?.textContent ?? "",
                        )
                      }
                    >
                      <Copy size={14} />
                    </button>
                    <pre>{children}</pre>
                  </section>
                ),
              }}
            >
              {text}
            </Markdown>
          ),
        }}
      />
    </MessagePrimitive.Root>
  );
}
export function Conversation({
  id,
  messages,
  busy,
  demoReady,
  generating,
  cardState,
  send,
  cancel,
  children,
}: {
  id: string;
  messages: Msg[];
  busy: boolean;
  demoReady: boolean;
  generating: boolean;
  cardState: string;
  send: (s: string, mode: string) => Promise<void>;
  cancel: () => void;
  children: ReactNode;
}) {
  const key = "draft/" + id,
    [draft, setDraft] = useState(() => sessionStorage.getItem(key) ?? ""),
    [mode, setMode] = useState("single"),
    [unread, newest] = useState(false),
    [sending, setSending] = useState(false);
  const area = useRef<HTMLDivElement>(null),
    bottom = useRef(true),
    restoring = useRef(true),
    ime = useRef(false),
    lock = useRef(false);
  async function submit(s: string) {
    if (lock.current || busy || !s.trim()) return;
    lock.current = true;
    setSending(true);
    try {
      await send(s.trim(), mode);
      setDraft("");
      sessionStorage.removeItem(key);
    } finally {
      lock.current = false;
      setSending(false);
    }
  }
  const runtime = useExternalStoreRuntime({
    messages,
    isRunning: generating,
    convertMessage: convert,
    onNew: async (m) => {
      const p = m.content[0];
      if (p?.type === "text") await submit(p.text);
    },
    onCancel: async () => cancel(),
  });
  const tail = messages.at(-1);
  useLayoutEffect(() => {
    if (!tail) return;
    const el = area.current!;
    if (restoring.current) {
      el.scrollTop = Number(
        sessionStorage.getItem("scroll/" + id) ?? el.scrollHeight,
      );
      bottom.current = el.scrollHeight - el.clientHeight - el.scrollTop < 40;
      restoring.current = false;
    } else if (bottom.current) el.scrollTop = el.scrollHeight;
    else newest(true);
  }, [tail?.id, tail?.revision, cardState, id]);
  return (
    <AssistantRuntimeProvider runtime={runtime}>
      <ThreadPrimitive.Root className="thread">
        <div
          className="history"
          ref={area}
          onScroll={(e) => {
            const el = e.currentTarget;
            bottom.current =
              el.scrollHeight - el.clientHeight - el.scrollTop < 40;
            if (bottom.current) newest(false);
            sessionStorage.setItem("scroll/" + id, String(el.scrollTop));
          }}
        >
          {!messages.length && (
            <div className="welcome">
              <span className="welcomeIcon">
                <Layers size={29} />
              </span>
              <h1>何から始めますか？</h1>
              <button disabled={!demoReady || busy || !!draft} onClick={() => {
                const demo = "Teams 投稿デモとして、general チャネルに「Copilot Hub からのテスト投稿です。」を送る承認案を作成してください。末尾の JSON の tool_calls に teams.post を1件含め、args に channelKey と text を指定してください。";
                setMode("single");
                setDraft(demo);
                sessionStorage.setItem(key, demo);
              }}>Teams 投稿デモを試す</button>
              {!demoReady && <p>Teams 投稿デモを使うには、左の「設定」でサイトと職場アカウントを登録してください。</p>}
            </div>
          )}
          <div className="reading">
            <ThreadPrimitive.Messages components={{ Message }} />
            {children}
          </div>
        </div>
        <div className="composeZone">
          {unread && (
            <button
              className="jump"
              onClick={() => {
                area.current!.scrollTop = area.current!.scrollHeight;
              }}
            >
              <ArrowDown />
              新着へ
            </button>
          )}
          <form
            className="composer"
            onSubmit={(e) => {
              e.preventDefault();
              void submit(draft).catch(() => {});
            }}
          >
            <textarea
              aria-label="依頼"
              placeholder="Copilot に依頼する…"
              value={draft}
              onChange={(e) => {
                setDraft(e.target.value);
                sessionStorage.setItem(key, e.target.value);
              }}
              onCompositionStart={() => (ime.current = true)}
              onCompositionEnd={() => (ime.current = false)}
              onKeyDown={(e) => {
                if (
                  e.key === "Enter" &&
                  !e.shiftKey &&
                  !ime.current &&
                  !e.nativeEvent.isComposing &&
                  e.nativeEvent.keyCode !== 229
                ) {
                  e.preventDefault();
                  e.currentTarget.form?.requestSubmit();
                }
              }}
            />
            <footer>
              <select
                aria-label="実行モード"
                value={mode}
                onChange={(e) => setMode(e.target.value)}
              >
                <option value="single">単一ロール</option>
                <option value="reviewed">独立レビュー付き</option>
              </select>
              <span className="hint">
                <CornerDownLeft size={12} /> 送信
              </span>
              {busy ? (
                <button type="button" aria-label="停止" onClick={cancel}>
                  <Square />
                </button>
              ) : (
                <button
                  className="submit"
                  aria-label="送信"
                  disabled={sending || !draft.trim()}
                >
                  <ArrowUp />
                </button>
              )}
            </footer>
          </form>
        </div>
      </ThreadPrimitive.Root>
    </AssistantRuntimeProvider>
  );
}
