import { createContext, useContext, useId, useMemo, useRef, useState, type ReactNode } from "react";
import {
  ArrowRight,
  Ban,
  Check,
  Clock,
  LoaderCircle,
  RotateCw,
  SkipForward,
  TriangleAlert,
  CircleX,
} from "lucide-react";
import type { ModelKey } from "@hub/contracts";
import { splitErrorCode, type Tone } from "../../lib/labels";
import type { StatusIcon } from "../../lib/spine";
import type { HubActions } from "../types";

export const ActionsContext = createContext<HubActions | null>(null);

export function useActions(): HubActions {
  const a = useContext(ActionsContext);
  if (!a) throw new Error("ActionsContext がありません");
  return a;
}

/** アプリ記章：1 点から 3 本に分かれて 1 点へ戻る線（分岐と統合） */
export function Mark({ className }: { className?: string }) {
  return (
    <svg className={className} viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.75" strokeLinecap="round" aria-hidden="true">
      <path d="M3.5 12H7" />
      <path d="M17 12h3.5" />
      <path d="M7 12c2.4 0 2.6-6 5-6s2.6 6 5 6" />
      <path d="M7 12h10" />
      <path d="M7 12c2.4 0 2.6 6 5 6s2.6-6 5-6" />
      <circle cx="3.5" cy="12" r="1.75" fill="currentColor" stroke="none" />
      <circle cx="20.5" cy="12" r="1.75" fill="currentColor" stroke="none" />
    </svg>
  );
}

/** モデル：8px の色片＋名前（色だけにしない） */
export function ModelBadge({ model, was }: { model: ModelKey; was?: boolean }) {
  return (
    <span className={was ? "mdl was" : "mdl"} data-m={model}>
      <i aria-hidden="true" />
      {model}
    </span>
  );
}

export function ModelSwap({ from, to }: { from: ModelKey; to: ModelKey }) {
  return (
    <span className="mdl-swap" aria-label={`${from} から ${to} に切り替え`}>
      <ModelBadge model={from} was />
      <ArrowRight className="ic-12" aria-hidden="true" />
      <ModelBadge model={to} />
    </span>
  );
}

export function StatusGlyph({ icon }: { icon: StatusIcon }) {
  switch (icon) {
    case "check":
      return <Check aria-hidden="true" />;
    case "spin":
      return <LoaderCircle className="spin" aria-hidden="true" />;
    case "clock":
      return <Clock aria-hidden="true" />;
    case "retry":
      return <RotateCw aria-hidden="true" />;
    case "alert":
      return <TriangleAlert aria-hidden="true" />;
    case "x":
      return <CircleX aria-hidden="true" />;
    case "skip":
      return <SkipForward aria-hidden="true" />;
    case "stop":
      return <Ban aria-hidden="true" />;
  }
}

/** 状態：アイコン＋文字（色は補助） */
export function Status({ tone, icon, children }: { tone: Tone; icon: StatusIcon; children: ReactNode }) {
  return (
    <span className={`st ${tone}`}>
      <StatusGlyph icon={icon} />
      <span>{children}</span>
    </span>
  );
}

export function Tag({ children, small, title }: { children: ReactNode; small?: boolean; title?: string }) {
  return (
    <span className={small ? "tag sm" : "tag"} title={title}>
      {children}
    </span>
  );
}

interface BusyGroupValue {
  /** 通信中のボタン（無ければ null） */
  busy: string | null;
  /** 群の中で 1 つだけ実行する（通信中の 2 回目以降は無視） */
  run(id: string, fn: () => Promise<unknown>): void;
}

const BusyGroupContext = createContext<BusyGroupValue | null>(null);

/**
 * 同じ対象への操作群（再試行／添付なし／外す／中止、承認／修正／却下 など）で 1 つの busy を共有する。
 * 通信中は群の中のボタンをすべて無効にし、隣のボタンの同時押下を防ぐ。
 */
export function BusyGroup({ children }: { children: ReactNode }) {
  const [busy, setBusy] = useState<string | null>(null);
  const running = useRef(false);
  const value = useMemo<BusyGroupValue>(
    () => ({
      busy,
      run: (id, fn) => {
        if (running.current) return;
        running.current = true;
        setBusy(id);
        void fn()
          .catch(() => undefined)
          .finally(() => {
            running.current = false;
            setBusy(null);
          });
      },
    }),
    [busy],
  );
  return <BusyGroupContext.Provider value={value}>{children}</BusyGroupContext.Provider>;
}

/** 群のどれかが通信中か（群の外なら常に false）。AsyncButton 以外の普通のボタンの無効化に使う */
export function useGroupBusy(): boolean {
  return useContext(BusyGroupContext)?.busy != null;
}

/** 非同期ボタン：処理中は無効（連続クリックで二重送信しない）。BusyGroup の中では群全体で 1 つだけ動く */
export function AsyncButton({
  onRun,
  className,
  icon,
  label,
  disabled,
  busyLabel,
  ungrouped,
}: {
  onRun: () => Promise<unknown>;
  className?: string;
  icon?: ReactNode;
  label: ReactNode;
  disabled?: boolean;
  busyLabel?: string;
  /** 群に属さない（プロンプトの取得など、対象の状態を変えない操作） */
  ungrouped?: boolean;
}) {
  const id = useId();
  const [ownBusy, setOwnBusy] = useState(false);
  const ctx = useContext(BusyGroupContext);
  const group = ungrouped ? null : ctx;
  const busy = group ? group.busy === id : ownBusy;
  const locked = group ? group.busy !== null : ownBusy;
  return (
    <button
      type="button"
      className={className ?? "btn"}
      disabled={disabled || locked}
      aria-busy={busy || undefined}
      onClick={() => {
        if (locked) return;
        if (group) {
          group.run(id, onRun);
          return;
        }
        setOwnBusy(true);
        void onRun()
          .catch(() => undefined)
          .finally(() => setOwnBusy(false));
      }}
    >
      {busy ? <LoaderCircle className="spin" aria-hidden="true" /> : icon}
      {busy && busyLabel ? busyLabel : label}
    </button>
  );
}

export function InlineError({ message }: { message: string | null }) {
  if (!message) return null;
  const { text, code } = splitErrorCode(message);
  return (
    <p className="inline-err" role="alert">
      <TriangleAlert aria-hidden="true" />
      <span>
        {text}
        {code ? <code className="err-code">{code}</code> : null}
      </span>
    </p>
  );
}
