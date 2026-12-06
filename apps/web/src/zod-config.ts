import { config } from "zod";

// CSP default-src 'self'（unsafe-eval なし）では Zod v4 の JIT（new Function）が使えない。
// 既定のままだとスキーマ生成時の可否判定で CSP 違反の報告が出るため、最初に JIT を切る（検証結果は同じ）。
// このモジュールは main.tsx の最初の import にする（スキーマを持つモジュールより先に評価されること）。
config({ jitless: true });
