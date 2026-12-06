import { apiErrorText } from "../../lib/labels";
import { HubApiError } from "../../runtime/api";

/**
 * 画面に出すエラー文。API エラー（HubApiError）は必ずコード→説明文の表（apiErrorText）を通し、
 * サーバーの英語メッセージやコード文字列をそのまま出さない。ストアが説明文に包んだ Error はその文を使う。
 */
export function errorText(e: unknown): string {
  if (e instanceof HubApiError) return apiErrorText(e.code);
  return e instanceof Error ? e.message : String(e);
}
