/** 最終回答内の根拠表記 `[W1]` を小タグへ変換するための純関数（CONTRACT §3.2） */

export type EvidencePiece = string | { worker: string };

const PATTERN = /\[(W[1-9][0-9]?)\]/g;
const HAS_EVIDENCE = /\[W[1-9][0-9]?\]/;

/** 文字列を通常テキストとワーカー参照に分割する。`[W1][W2]` や文中の `[W3]` に対応 */
export function splitEvidence(text: string): EvidencePiece[] {
  const out: EvidencePiece[] = [];
  let last = 0;
  for (const m of text.matchAll(PATTERN)) {
    const at = m.index;
    if (at > last) out.push(text.slice(last, at));
    out.push({ worker: m[1] });
    last = at + m[0].length;
  }
  if (last < text.length) out.push(text.slice(last));
  // タグ直前の空白は詰める（「内定 [W1]」→「内定」＋タグ）
  for (let i = 0; i < out.length - 1; i++) {
    const cur = out[i];
    if (typeof cur === "string" && typeof out[i + 1] !== "string") {
      out[i] = cur.replace(/[\s\p{Zs}]+$/u, "");
    }
  }
  return out.filter((p) => p !== "");
}

/** 本文に現れるワーカー参照の一覧（出現順・重複なし） */
export function evidenceWorkers(text: string): string[] {
  const seen: string[] = [];
  for (const m of text.matchAll(PATTERN)) if (!seen.includes(m[1])) seen.push(m[1]);
  return seen;
}

interface MdText {
  type: "text";
  value: string;
}
interface MdParent {
  type: string;
  children?: MdNode[];
}
type MdNode = MdText | (MdParent & { value?: string; data?: Record<string, unknown> });

/** remark プラグイン：text ノード中の `[W1]` を `<span class="ev">W1</span>` に置き換える（コード内は対象外） */
export function remarkEvidence() {
  return (tree: MdNode) => {
    const walk = (node: MdNode) => {
      if (!("children" in node) || !node.children) return;
      if (node.type === "code" || node.type === "inlineCode") return;
      const next: MdNode[] = [];
      for (const child of node.children) {
        if (child.type === "text" && typeof child.value === "string" && HAS_EVIDENCE.test(child.value)) {
          for (const piece of splitEvidence(child.value)) {
            if (typeof piece === "string") next.push({ type: "text", value: piece });
            else
              next.push({
                type: "evidence",
                children: [{ type: "text", value: piece.worker }],
                data: { hName: "span", hProperties: { className: ["ev"], title: `根拠：${piece.worker} の回答` } },
              });
          }
        } else {
          walk(child);
          next.push(child);
        }
      }
      node.children = next;
    };
    walk(tree);
  };
}
