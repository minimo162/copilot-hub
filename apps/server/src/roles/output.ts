import { parseHTML } from "linkedom";
import {
  delegatePlanEnvelope,
  directPlanEnvelope,
  finalIntegrateEnvelope,
  redelegateIntegrateEnvelope,
  sanitizeTaskAttachments,
  validatePlan,
  type DroppedAttachment,
  type IntegrateEnvelope,
  type NoteCode,
  type PlanEnvelope,
} from "@hub/contracts";

const FENCE = String.fromCharCode(96).repeat(3);
const MAX_JSON_BLOCK_CHARS = 128000;

export interface ExtractedOutput {
  body: string;
  rawJson?: string;
  parsed?: unknown;
  jsonError?: string;
}

function isRecord(v: unknown): v is Record<string, unknown> {
  return typeof v === "object" && v !== null && !Array.isArray(v);
}

function parseJsonBlock(
  body: string,
  json: string | undefined,
): ExtractedOutput {
  const trimmedBody = body.trim();
  if (json === undefined) {
    return {
      body: trimmedBody,
      jsonError: "末尾の json コードフェンスが見つかりません",
    };
  }
  if (json.length > MAX_JSON_BLOCK_CHARS) {
    return {
      body: trimmedBody,
      rawJson: json,
      jsonError: "末尾の json ブロックが上限サイズを超えています",
    };
  }
  try {
    const parsed: unknown = JSON.parse(json);
    return { body: trimmedBody, rawJson: json, parsed };
  } catch (e) {
    return {
      body: trimmedBody,
      rawJson: json,
      jsonError: `JSON 構文エラー: ${e instanceof Error ? e.message : "parse failed"}`,
    };
  }
}

/**
 * プレーンテキスト（Markdown）から本文と末尾の単一 ```json フェンスを分離する（CONTRACT §3.2）。
 */
export function extractFromText(text: string): ExtractedOutput {
  const lines = text.trimEnd().replace(/\r\n?/g, "\n").split("\n");
  let opening = -1;
  let marker = "";
  let lang = "";
  let last = -1;

  for (let i = 0; i < lines.length; i++) {
    const m = /^ {0,3}(`{3,}|~{3,})(.*)$/.exec(lines[i]);
    if (!m) continue;
    if (!marker) {
      opening = i;
      marker = m[1];
      lang = m[2].trim();
      last = -1;
    } else if (
      m[1][0] === marker[0] &&
      m[1].length >= marker.length &&
      !m[2].trim()
    ) {
      marker = "";
      last = i;
    }
  }

  if (last === lines.length - 1 && lang === "json") {
    return parseJsonBlock(
      lines.slice(0, opening).join("\n"),
      lines.slice(opening + 1, -1).join("\n"),
    );
  }
  return parseJsonBlock(text, undefined);
}

/**
 * 個人面 Copilot のコードブロック（`.scriptor-component-code-block`）を
 * `<pre><code class="language-...">` へ正規化する。
 * `.scriptor-component-code-block` を含まない DOM には一切触れない。
 * 行の `data-line-index` が 0 から連続していないブロックは `incomplete` に登録する。
 */
function normalizeScriptorCodeBlocks(
  doc: ReturnType<typeof parseHTML>["document"],
  root: Element,
): WeakSet<Element> {
  const incomplete = new WeakSet<Element>();
  const blocks = Array.from(
    root.querySelectorAll(".scriptor-component-code-block"),
  );
  for (const block of blocks) {
    if (!root.contains(block) || !block.parentNode) continue;

    const identity = block.querySelector(
      '[data-testid="one-copilot-code-identity"]',
    );
    const rawLang = (identity?.textContent ?? "")
      .replace(/[`\r\n]+/g, "")
      .trim()
      .toLowerCase();
    const lang = rawLang ? rawLang.replace(/\s+/g, "-") : "";

    const textbox = block.querySelector('[role="textbox"]');
    const lineEls = textbox
      ? Array.from(textbox.querySelectorAll("[data-line-index]")).filter(
          (el) => !el.parentElement?.closest("[data-line-index]"),
        )
      : [];

    const parsedLines: Array<{ index: number; text: string }> = [];
    let invalidIndex = false;
    for (const el of lineEls) {
      const attr = (el.getAttribute("data-line-index") ?? "").trim();
      if (!/^\d+$/.test(attr)) {
        invalidIndex = true;
        continue;
      }
      parsedLines.push({
        index: Number(attr),
        text: el.textContent ?? "",
      });
    }
    parsedLines.sort((a, b) => a.index - b.index);

    const contiguous =
      !invalidIndex &&
      parsedLines.length > 0 &&
      parsedLines.every((item, i) => item.index === i);

    const pre = doc.createElement("pre");
    const code = doc.createElement("code");
    if (lang) {
      code.setAttribute("class", `language-${lang}`);
    }
    code.textContent = parsedLines.map((item) => item.text).join("\n");
    pre.appendChild(code);

    if (!contiguous) {
      incomplete.add(pre);
    }
    block.parentNode.replaceChild(pre, block);
  }
  return incomplete;
}

/**
 * Copilot の応答 HTML（DOM）を Markdown 化し、末尾の `<pre><code class="language-json">` を分離する（CONTRACT §3.2）。
 */
export function extractFromDOM(html: string, expectedRunId?: string): ExtractedOutput {
  const doc = parseHTML("<html><body><main></main></body></html>").document;
  const root = doc.querySelector("main");
  if (!root) return parseJsonBlock("", undefined);

  root.innerHTML = html;
  root.querySelectorAll("script,style,button,svg,img").forEach((n) => n.remove());
  const incompleteCodeBlocks = normalizeScriptorCodeBlocks(doc, root);

  function terminal(el: Element): Element | null {
    const last = Array.from(el.childNodes)
      .reverse()
      .find((n) => n.nodeType === 1 || (n.textContent ?? "").trim().length > 0);
    if (!last || last.nodeType !== 1) return null;
    const child = last as Element;
    return ["DIV", "SECTION", "ARTICLE"].includes(child.tagName)
      ? terminal(child)
      : child;
  }

  const end = terminal(root);
  const code =
    end?.tagName === "PRE" &&
    !incompleteCodeBlocks.has(end) &&
    end.firstElementChild?.tagName === "CODE"
      ? end.firstElementChild
      : null;
  const json = code?.classList.contains("language-json")
    ? (code.textContent ?? "")
    : undefined;
  if (json !== undefined) end?.remove();

  const output = parseJsonBlock(nodeToMarkdown(root), json);
  // Copilot が末尾の制御ブロックを通常の段落にも重複表示することがある。
  // 当該 run の有効な直接回答・統合回答と完全一致する末尾の1段落だけを省く。
  const raw = json?.trim();
  if (expectedRunId && raw && output.body.endsWith("\n\n" + raw) &&
      isRecord(output.parsed) && output.parsed.run === expectedRunId &&
      (directPlanEnvelope.safeParse(output.parsed).success || finalIntegrateEnvelope.safeParse(output.parsed).success)) {
    output.body = output.body.slice(0, -raw.length).trimEnd();
  }
  return output;
}

/**
 * ワーカー回答など JSON 契約のない HTML を素の Markdown へ変換する。
 */
export function domToMarkdown(html: string): string {
  const doc = parseHTML("<html><body><main></main></body></html>").document;
  const root = doc.querySelector("main");
  if (!root) return "";
  root.innerHTML = html;
  root.querySelectorAll("script,style,button,svg,img").forEach((n) => n.remove());
  normalizeScriptorCodeBlocks(doc, root);
  return nodeToMarkdown(root).trim();
}

/** GFM の表は 1 行 1 レコード。セル内の段落や縦棒を行・列の区切りにしない。 */
function tableToMarkdown(table: Element): string {
  const children = Array.from(table.children);
  const caption = children.find((el) => el.tagName === "CAPTION");
  const title = caption ? nodeToMarkdown(caption, true).trim() : "";
  const rows = children
    .flatMap((el) => ["THEAD", "TBODY", "TFOOT"].includes(el.tagName) ? Array.from(el.children) : [el])
    .filter((el) => el.tagName === "TR")
    .map((row) => Array.from(row.children).filter((el) => el.tagName === "TH" || el.tagName === "TD"))
    .filter((cells) => cells.length > 0);
  if (!rows.length) return title ? `\n\n${title}\n\n` : "";

  const lines = rows.map((cells) => cells.map((cell) =>
    nodeToMarkdown(cell, true).trim().replace(/\s+/g, (space) => /[\r\n]/.test(space) ? " " : space),
  ));
  // 結合セルや入れ子は GFM では表現できない。誤った列に値を移さず、行ごとの読み順を残す。
  if (table.querySelector("table") || rows.some((row) => row.some((cell) =>
    ["rowspan", "colspan"].some((attr) => cell.hasAttribute(attr) && cell.getAttribute(attr) !== "1"),
  ))) {
    return "\n\n" + [title, ...lines.map((row) => row.join(" ／ "))].filter(Boolean).join("\n\n") + "\n\n";
  }
  // 先頭行より後ろの行が長い場合も末尾のセルが GFM で切り捨てられないようにする。
  const width = lines.reduce((max, row) => Math.max(max, row.length), 0);
  while (lines[0].length < width) lines[0].push("");
  // 縦棒の直前のバックスラッシュだけを二重にし、縦棒を常に奇数本でエスケープする。
  const escapePipes = (text: string) => text.replace(/(\\*)\||\\+/g, (part, slashes: string | undefined) =>
    slashes === undefined ? part : slashes + slashes + "\\|",
  );
  const markdown = lines.map((row) =>
    "| " + row.map(escapePipes).join(" | ") + " |",
  );
  markdown.splice(1, 0, "| " + Array<string>(width).fill("---").join(" | ") + " |");
  return "\n\n" + (title ? title + "\n\n" : "") + markdown.join("\n") + "\n\n";
}

function nodeToMarkdown(n: Node, tableText = false): string {
  if (n.nodeType === 3) {
    const text = n.textContent ?? "";
    // 表の値が HTML タグや GFM の取り消し線として解釈されるのを防ぐ。
    // 生成したリンクの URL とコードの中身には触れない。
    return tableText
      ? text.replaceAll("&", "&amp;").replaceAll("<", "&lt;").replaceAll(">", "&gt;").replaceAll("~", "\\~")
      : text;
  }
  const e = n as Element;
  const t = e.tagName;
  if (t === "TABLE") return tableToMarkdown(e);
  const inner = Array.from(n.childNodes, (child) =>
    nodeToMarkdown(child, tableText && t !== "CODE" && t !== "PRE"),
  ).join("");
  if (/^H[1-6]$/.test(t)) {
    return "\n\n" + "#".repeat(Number(t[1])) + " " + inner + "\n\n";
  }
  switch (t) {
    case "PRE": {
      const raw = e.textContent ?? "";
      const safe = FENCE.padEnd(
        Math.max(
          3,
          ...Array.from(raw.matchAll(/`+/g), (m) => m[0].length + 1),
        ),
        FENCE[0],
      );
      return (
        "\n\n" +
        safe +
        (e.firstElementChild?.className ?? "").replace("language-", "") +
        "\n" +
        raw +
        "\n" +
        safe +
        "\n\n"
      );
    }
    case "CODE":
      return "`" + inner + "`";
    case "STRONG":
    case "B":
      return "**" + inner + "**";
    case "EM":
      return "*" + inner + "*";
    case "LI":
      return (
        (e.parentElement?.tagName === "OL"
          ? `${Array.from(e.parentElement.children).indexOf(e) + 1}. `
          : "- ") +
        inner.trim() +
        "\n"
      );
    case "A": {
      const url = e.getAttribute("href") ?? "";
      return /^https?:\/\//i.test(url)
        ? `[${inner}](<${url.replace(/[<>\s]/g, encodeURIComponent)}>)`
        : inner;
    }
    case "BLOCKQUOTE":
      return (
        "\n\n" +
        inner
          .trim()
          .split("\n")
          .map((s) => "> " + s)
          .join("\n") +
        "\n\n"
      );
    case "BR":
      return "\n";
    case "P":
    case "DIV":
    case "UL":
    case "OL":
      return "\n\n" + inner.trim() + "\n\n";
    default:
      return inner;
  }
}

export type PlanParseResult =
  | {
      ok: true;
      body: string;
      plan: PlanEnvelope;
      droppedAttachments: DroppedAttachment[];
      memoryProposalsDropped: boolean;
    }
  | {
      ok: false;
      body: string;
      error: string;
    };

/**
 * オーケストレーター plan（turn1）の抽出結果を検証する（CONTRACT §3.2・§3.3）。
 * direct で memory_proposals のみ不正な場合は回答を採用し提案のみ破棄する。
 */
export function parsePlanOutput(
  extracted: ExtractedOutput,
  runId: string,
  attachmentNames: readonly string[],
): PlanParseResult {
  if (extracted.jsonError || !isRecord(extracted.parsed)) {
    return {
      ok: false,
      body: extracted.body,
      error: extracted.jsonError ?? "JSON オブジェクトではありません",
    };
  }
  const raw = extracted.parsed;
  if (raw.hub !== 1) {
    return { ok: false, body: extracted.body, error: "hub は 1 である必要があります" };
  }
  if (raw.run !== runId) {
    return {
      ok: false,
      body: extracted.body,
      error: `run ID が一致しません（期待: ${runId}）`,
    };
  }

  if (raw.mode === "direct") {
    const strict = directPlanEnvelope.safeParse(raw);
    if (strict.success) {
      return {
        ok: true,
        body: extracted.body,
        plan: strict.data,
        droppedAttachments: [],
        memoryProposalsDropped: false,
      };
    }
    const withoutProposals = directPlanEnvelope.safeParse({
      ...raw,
      memory_proposals: [],
    });
    if (withoutProposals.success) {
      return {
        ok: true,
        body: extracted.body,
        plan: withoutProposals.data,
        droppedAttachments: [],
        memoryProposalsDropped: true,
      };
    }
    return {
      ok: false,
      body: extracted.body,
      error: strict.error.issues.map((i) => i.message).join("; "),
    };
  }

  if (raw.mode === "delegate") {
    const parsed = delegatePlanEnvelope.safeParse(raw);
    if (!parsed.success) {
      return {
        ok: false,
        body: extracted.body,
        error: parsed.error.issues.map((i) => i.message).join("; "),
      };
    }
    const validated = validatePlan(parsed.data, attachmentNames);
    if (!validated.ok) {
      return {
        ok: false,
        body: extracted.body,
        error: validated.issues.map((i) => i.message).join("; "),
      };
    }
    return {
      ok: true,
      body: extracted.body,
      plan: validated.plan,
      droppedAttachments: validated.droppedAttachments,
      memoryProposalsDropped: false,
    };
  }

  return {
    ok: false,
    body: extracted.body,
    error: 'mode は "direct" または "delegate" である必要があります',
  };
}

export interface IntegrateParseResult {
  body: string;
  envelope: IntegrateEnvelope;
  droppedAttachments: DroppedAttachment[];
  memoryProposalsDropped: boolean;
  forcedFinal: boolean;
  fallbackNote?: string;
  /** fallbackNote の記録コード（最大ラウンドで再委譲を抑止したときは REDELEGATE_FORCED_FINAL） */
  fallbackCode?: NoteCode;
}

/**
 * オーケストレーター integrate（turn2 以降）の抽出結果を検証する（CONTRACT §3.1・§3.2・§12-4）。
 * ラウンド 2（forceFinal=true）では redelegate を禁止し、final として確定する。
 */
export function parseIntegrateOutput(
  extracted: ExtractedOutput,
  runId: string,
  attachmentNames: readonly string[],
  forceFinal: boolean,
): IntegrateParseResult {
  const makeFinalFallback = (
    fallbackNote: string,
    forcedFinal: boolean,
    memoryProposalsDropped = false,
    fallbackCode: NoteCode = "INFO",
  ): IntegrateParseResult => ({
    body: extracted.body,
    envelope: {
      hub: 1,
      run: runId,
      action: "final",
      memory_proposals: [],
    },
    droppedAttachments: [],
    memoryProposalsDropped,
    forcedFinal,
    fallbackNote,
    fallbackCode,
  });

  if (extracted.jsonError || !isRecord(extracted.parsed)) {
    return makeFinalFallback(
      extracted.jsonError ?? "統合 JSON が取得できなかったため本文を最終回答として採用しました",
      forceFinal,
    );
  }

  const raw = extracted.parsed;
  if (raw.hub !== 1 || raw.run !== runId) {
    return makeFinalFallback(
      "統合 JSON の hub/run が一致しなかったため本文を最終回答として採用しました",
      forceFinal,
    );
  }

  if (raw.action === "redelegate") {
    if (forceFinal) {
      return makeFinalFallback(
        "最大ラウンド数に達しているため再委譲を抑止し最終回答として確定しました",
        true,
        false,
        "REDELEGATE_FORCED_FINAL",
      );
    }
    const parsed = redelegateIntegrateEnvelope.safeParse(raw);
    if (!parsed.success) {
      return makeFinalFallback(
        `再委譲 JSON が不正なため最終回答として採用しました: ${parsed.error.issues.map((i) => i.message).join("; ")}`,
        false,
      );
    }
    const { tasks, droppedAttachments } = sanitizeTaskAttachments(
      parsed.data.tasks,
      attachmentNames,
    );
    return {
      body: extracted.body,
      envelope: { ...parsed.data, tasks },
      droppedAttachments,
      memoryProposalsDropped: false,
      forcedFinal: false,
    };
  }

  if (raw.action === "final") {
    const strict = finalIntegrateEnvelope.safeParse(raw);
    if (strict.success) {
      return {
        body: extracted.body,
        envelope: strict.data,
        droppedAttachments: [],
        memoryProposalsDropped: false,
        forcedFinal: false,
      };
    }
    const withoutProposals = finalIntegrateEnvelope.safeParse({
      ...raw,
      memory_proposals: [],
    });
    if (withoutProposals.success) {
      return {
        body: extracted.body,
        envelope: withoutProposals.data,
        droppedAttachments: [],
        memoryProposalsDropped: true,
        forcedFinal: false,
      };
    }
    return makeFinalFallback(
      `統合 JSON が不正なため最終回答として採用しました: ${strict.error.issues.map((i) => i.message).join("; ")}`,
      forceFinal,
      true,
    );
  }

  return makeFinalFallback(
    'action が "final" / "redelegate" ではないため本文を最終回答として採用しました',
    forceFinal,
  );
}
