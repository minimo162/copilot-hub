/** 設定画面の表示モデルと、外部変更の取り込み（純関数。CONTRACT §7・v1.0.1 C1/C2/C8） */

import type { AccountKind, Settings } from "@hub/contracts";
import { syncSetupMissing } from "./memory";

/** 個人の Microsoft アカウントで使う Copilot の URL（ALLOWED_COPILOT_HOSTS に含まれる。サーバーが受理する値） */
export const PERSONAL_COPILOT_URL = "https://copilot.cloud.microsoft/chat";

export const ACCOUNT_KIND_LABELS: Record<AccountKind, string> = {
  work: "職場（M365）",
  personal: "個人",
};

/** 「アカウント」行の見出しとヒント（work は v1.0.0 と同じ文言） */
export function accountFieldCopy(kind: AccountKind): { label: string; hint: string } {
  if (kind === "personal") {
    return {
      label: "アカウント（任意）",
      hint: "空欄のままで自動操作できます。入れた場合は、専用 Edge のサインイン先（メール、または「個人用アカウント」の表示）と照合します。",
    };
  }
  return { label: "職場アカウント", hint: "専用 Edge のサインイン先と照合します。" };
}

/**
 * 保存済みの基準値が外から変わったとき（`settings.changed`・別タブ・API からの変更）に、
 * 未保存の編集を保ったままフォームを新しい基準値へ載せ替える。
 * 利用者が触っていない項目（form と旧基準値が同じ）だけ新しい値にし、編集中の項目はそのまま残す。
 */
export function rebaseForm(oldBase: Settings, form: Settings, next: Settings): Settings {
  const out: Record<string, unknown> = { ...next };
  for (const k of Object.keys(form) as (keyof Settings)[]) {
    if (!Object.is(form[k], oldBase[k])) out[k] = form[k];
  }
  return out as Settings;
}

/** 2 つの設定が同じ内容か（参照ではなく値で比べる） */
export function sameSettings(a: Settings, b: Settings): boolean {
  const keys = new Set([...Object.keys(a), ...Object.keys(b)] as (keyof Settings)[]);
  for (const k of keys) if (!Object.is(a[k], b[k])) return false;
  return true;
}

/**
 * SharePoint 節の末尾に出す案内（保存済みの値から決める。null なら何も出さない）。
 * 同期は保存済みの職場アカウントとサイト URL の両方が要る（サーバーは片方でも欠けると SETUP_REQUIRED）。
 * 保存済みの項目をもう一度「保存して」とは言わず、足りない項目だけを案内する。
 */
export function syncSetupNote(kind: AccountKind, savedAccount: string, savedSite: string, dirty: boolean): string | null {
  const missing = syncSetupMissing(savedAccount, savedSite);
  if (missing.length === 0) return dirty ? "先に変更を保存してください。" : null;
  const needAccount = missing.includes("職場アカウント");
  const needSite = missing.includes("サイト URL");
  if (kind === "personal") {
    // 個人モードの「アカウント」は任意。SharePoint 同期を使うときだけ職場アカウントが要る
    if (!needSite)
      return "サイト URL は保存済みです。同期には職場アカウントも要ります。上の「アカウント」に職場アカウントを保存してから、専用 Edge でその職場アカウントにサインイン → フォルダーを初期化 の順に進めます。";
    if (!needAccount)
      return "同期する場合は、サイト URL を保存してから、専用 Edge で「アカウント」の職場アカウントにサインイン → フォルダーを初期化 の順に進めます（SharePoint 同期は職場アカウントが前提です）。";
    return "同期する場合は、上の「アカウント」に職場アカウントを、サイト URL と一緒に保存してから、専用 Edge でその職場アカウントにサインイン → フォルダーを初期化 の順に進めます。";
  }
  if (!needSite) return `${missing.join("と")}を保存すると、専用 Edge を開いてフォルダーを初期化できます。`;
  return "同期する場合は、上の「職場アカウント」とサイト URL を保存してから、専用 Edge を開いてサインイン → フォルダーを初期化 の順に進めます。";
}
