import { isValidElement, type ReactNode } from "react";
import type { Nodes, Root } from "mdast";
import ReactMarkdown, { type Components } from "react-markdown";
import remarkGfm from "remark-gfm";
import { remarkEvidence } from "../../lib/evidence";

/** リンクは http(s) のみ許可（それ以外は無効化）。生 HTML は表示しない */
export function safeUrl(url: string): string {
  return /^https?:\/\//i.test(url) ? url : "";
}

/** 子要素の表示文字列（表セルの長さ判定用） */
export function textOf(node: ReactNode): string {
  if (node == null || typeof node === "boolean") return "";
  if (typeof node === "string" || typeof node === "number") return String(node);
  if (Array.isArray(node)) return node.map(textOf).join("");
  if (isValidElement<{ children?: ReactNode }>(node)) return textOf(node.props.children);
  return "";
}

/** 短いセル（担当・期限・ID など）は 1 文字ずつ折り返させない */
export const SHORT_CELL = 12;

const components: Components = {
  a: ({ href, children }) =>
    href ? (
      <a href={href} target="_blank" rel="noopener noreferrer">
        {children}
      </a>
    ) : (
      <span>{children}</span>
    ),
  // 収まらない表は表だけを横スクロールさせる（ページ全体は横に動かさない）
  table: ({ children }) => (
    <div className="md-table">
      <table>{children}</table>
    </div>
  ),
  td: ({ children, style }) => (
    <td className={textOf(children).trim().length <= SHORT_CELL ? "nw" : undefined} style={style}>
      {children}
    </td>
  ),
};

// サーバーは表の区切りと区別するため、縦棒直前の N 本を 2N+1 本にする。
// remark-gfm は通常セルで N 本、インラインコードでは 2N 本を返す。
// コード内のその箇所だけを戻し、パスの区切りや表の外のコードには触れない。
function remarkTableCode() {
  function walk(node: Nodes, inCell: boolean): void {
    if (inCell && node.type === "inlineCode") {
      node.value = node.value.replace(/\\+/g, (slashes, offset: number, text: string) =>
        text[offset + slashes.length] === "|" && slashes.length % 2 === 0
          ? slashes.slice(0, slashes.length / 2)
          : slashes,
      );
    }
    if ("children" in node) {
      for (const child of node.children) walk(child, inCell || node.type === "tableCell");
    }
  }
  return (tree: Root) => walk(tree, false);
}

export function Markdown({ text }: { text: string }) {
  return (
    <div className="md">
      <ReactMarkdown remarkPlugins={[remarkGfm, remarkTableCode, remarkEvidence]} skipHtml urlTransform={safeUrl} components={components}>
        {text}
      </ReactMarkdown>
    </div>
  );
}
