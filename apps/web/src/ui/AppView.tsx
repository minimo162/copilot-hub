import { LoaderCircle, TriangleAlert } from "lucide-react";
import { Mark } from "./common/parts";
import { ChatView } from "./chat/ChatView";
import { MemoryView } from "./memory/MemoryView";
import { SettingsView } from "./settings/SettingsView";
import { Shell } from "./Shell";
import type { ChatData, ShellData } from "./types";

export function AppView({ shell, chat }: { shell: ShellData; chat: ChatData }) {
  const route = shell.route;
  if (route.view === "memory")
    return (
      <Shell shell={shell} title="長期記憶">
        <MemoryView overview={shell.overview} now={shell.now} account={shell.account} site={shell.site} cdpState={shell.cdpState} />
      </Shell>
    );
  if (route.view === "settings")
    return (
      <Shell shell={shell} title="設定">
        <SettingsView
          version={shell.health?.version ?? "—"}
          device={shell.health?.device ?? ""}
          dataDir={shell.health?.dataDir ?? ""}
          cdpState={shell.cdpState}
          stored={shell.settings}
        />
      </Shell>
    );
  const title = chat.data?.thread.title ?? (chat.threadId ? "スレッド" : "新しいスレッド");
  return (
    <Shell shell={shell} title={title}>
      <ChatView chat={chat} now={shell.now} />
    </Shell>
  );
}

/** 起動直後（セッション確認中） */
export function BootScreen() {
  return (
    <div className="screen" aria-busy="true">
      <div className="screen-in">
        <Mark className="screen-mark" />
        <p className="pending-line">
          <LoaderCircle className="spin" aria-hidden="true" />
          接続しています
        </p>
      </div>
    </div>
  );
}

/** セッション切れ：一度きりトークンは再利用できないため、再起動を案内する */
export function SessionExpiredScreen() {
  return (
    <div className="screen" role="alert">
      <div className="screen-in">
        <Mark className="screen-mark" />
        <h1 className="screen-title">セッションが切れました</h1>
        <p className="screen-text">安全のため、この画面からは再ログインできません。次の手順で開き直してください。</p>
        <ol className="screen-steps">
          <li>
            <span className="manual-n">1</span>
            <span>copilot-hub を終了して、もう一度起動します。</span>
          </li>
          <li>
            <span className="manual-n">2</span>
            <span>起動時に開くブラウザのページ（または表示された URL）から入り直します。</span>
          </li>
        </ol>
        <p className="screen-note">実行中だった依頼と下書きはサーバー側に保存されています。開き直すと同じ状態に戻ります。</p>
      </div>
    </div>
  );
}

/** サーバーに届かない・初期化に失敗した */
export function FatalScreen({ message, onRetry }: { message: string; onRetry: () => void }) {
  return (
    <div className="screen" role="alert">
      <div className="screen-in">
        <Mark className="screen-mark" />
        <h1 className="screen-title">
          <TriangleAlert aria-hidden="true" />
          サーバーに接続できません
        </h1>
        <p className="screen-text">{message}</p>
        <p className="screen-note">copilot-hub が起動しているか確認してください。</p>
        <div className="actions">
          <button type="button" className="btn strong" onClick={onRetry}>
            もう一度試す
          </button>
        </div>
      </div>
    </div>
  );
}
