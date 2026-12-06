import { diffLines } from "diff";
import type {
  CanonicalFile,
  DiffPart,
  MemoryEntry,
  MemoryProposalEntry,
} from "@hub/contracts";
import { norm } from "./paths";

const ENTRY_PATTERN = /^- (\d{4}-\d{2}-\d{2}) 【([^】\r\n]+)】(.*)$/;

export interface ParsedLine {
  line: number;
  raw: string;
  entry?: MemoryEntry;
}

export interface ProposalItemSpec {
  target: CanonicalFile;
  category: string;
  op: "add" | "update";
  match?: string;
  line: string;
  reason: string;
}

export function parseDocument(text: string): ParsedLine[] {
  const normalized = norm(text);
  const lines = normalized.split("\n");
  return lines.map((raw, idx) => {
    const m = ENTRY_PATTERN.exec(raw);
    if (!m) return { line: idx + 1, raw };
    return {
      line: idx + 1,
      raw,
      entry: {
        line: idx + 1,
        date: m[1],
        category: m[2],
        text: m[3].trim(),
      },
    };
  });
}

export function serializeDocument(lines: readonly ParsedLine[]): string {
  return lines.map((l) => l.raw).join("\n");
}

export function parseEntries(text: string): MemoryEntry[] {
  const entries: MemoryEntry[] = [];
  for (const parsed of parseDocument(text)) {
    if (parsed.entry) entries.push(parsed.entry);
  }
  return entries;
}

export function countLines(text: string): number {
  const normalized = norm(text);
  if (normalized.length === 0) return 0;
  const trimmed = normalized.endsWith("\n")
    ? normalized.slice(0, -1)
    : normalized;
  return trimmed.length === 0 ? 0 : trimmed.split("\n").length;
}

export function formatMemoryLine(
  date: string,
  category: string,
  body: string,
): string {
  const trimmed = body.trim();
  if (ENTRY_PATTERN.test(trimmed)) return trimmed;
  return `- ${date} 【${category}】${trimmed}`;
}

export function extractDateFromFormattedLine(line: string): string | undefined {
  const m = ENTRY_PATTERN.exec(line);
  return m?.[1];
}

export function computeLineDiff(before: string, after: string): DiffPart[] {
  return diffLines(norm(before), norm(after)).map((part) => ({
    value: part.value,
    added: Boolean(part.added),
    removed: Boolean(part.removed),
    count: part.count ?? countLines(part.value),
  }));
}

export function applyProposalItems(
  baseText: string,
  items: readonly ProposalItemSpec[],
  date: string,
): {
  entries: MemoryProposalEntry[];
  proposedText: string;
  conflict: boolean;
} {
  const normalizedBase = norm(baseText);
  const hadTrailingNewline = normalizedBase.endsWith("\n");
  const bodyWithoutFinalNl = hadTrailingNewline
    ? normalizedBase.slice(0, -1)
    : normalizedBase;
  const workingLines =
    bodyWithoutFinalNl.length === 0 ? [] : bodyWithoutFinalNl.split("\n");

  let modified = false;
  const entries: MemoryProposalEntry[] = [];

  for (let index = 0; index < items.length; index++) {
    const item = items[index];
    const formattedLine = formatMemoryLine(date, item.category, item.line);

    if (item.op === "add") {
      workingLines.push(formattedLine);
      modified = true;
      entries.push({
        index,
        target: item.target,
        category: item.category,
        op: "add",
        line: item.line,
        formattedLine,
        reason: item.reason,
        conflict: false,
      });
      continue;
    }

    const matchStr = item.match ?? "";
    const matchedIndices: number[] = [];
    if (matchStr.length > 0) {
      for (let i = 0; i < workingLines.length; i++) {
        if (workingLines[i].includes(matchStr)) {
          matchedIndices.push(i);
        }
      }
    }

    if (matchedIndices.length === 1) {
      workingLines[matchedIndices[0]] = formattedLine;
      modified = true;
      entries.push({
        index,
        target: item.target,
        category: item.category,
        op: "update",
        match: matchStr,
        line: item.line,
        formattedLine,
        reason: item.reason,
        conflict: false,
      });
    } else if (matchedIndices.length === 0) {
      entries.push({
        index,
        target: item.target,
        category: item.category,
        op: "update",
        match: matchStr,
        line: item.line,
        formattedLine,
        reason: item.reason,
        conflict: true,
        conflictReason: "一致する行が見つかりません",
      });
    } else {
      entries.push({
        index,
        target: item.target,
        category: item.category,
        op: "update",
        match: matchStr,
        line: item.line,
        formattedLine,
        reason: item.reason,
        conflict: true,
        conflictReason: `複数の行（${matchedIndices.length}件）に一致したため特定できません`,
      });
    }
  }

  const proposedText = !modified
    ? normalizedBase
    : workingLines.length === 0
      ? ""
      : workingLines.join("\n") + "\n";

  return {
    entries,
    proposedText,
    conflict: entries.some((e) => e.conflict),
  };
}
