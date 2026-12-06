import {
  existsSync,
  lstatSync,
  mkdirSync,
  realpathSync,
  rmSync,
} from "node:fs";
import { open } from "node:fs/promises";
import { createHash } from "node:crypto";
import { extname, isAbsolute, join, relative, resolve, sep } from "node:path";
import {
  ATTACH_EXTENSIONS,
  ATTACH_LIMITS,
  type Attachment,
} from "@hub/contracts";
import { Fault, uid, type Store } from "../db/store";
import type { StagedAttachment } from "../ports";

export interface StoredAttachment extends Attachment {
  relPath: string;
}

export interface AttachmentLimits {
  maxFiles: number;
  maxFileBytes: number;
  maxTotalBytes: number;
}

const ACCEPTED_EXTENSIONS = new Set<string>(ATTACH_EXTENSIONS);

const WINDOWS_RESERVED = /^(con|prn|aux|nul|com[1-9]|lpt[1-9])$/i;

const MAX_NAME_LEN = 255;

/**
 * 生のファイル名を安全な単一ファイル名へ正規化し、拡張子を検証する（CONTRACT §4）。
 * パストラバーサル・制御文字・予約名・末尾ドット空白を除去し 255 文字以内へ収める。
 */
export function sanitizeFileName(raw: string): string {
  if (typeof raw !== "string") throw new Fault("INVALID_FILENAME", 422);
  // ブラウザ・OS 双方の区切り文字で basename のみ抽出
  const normalizedSlashes = raw.replace(/\\/g, "/");
  const base = normalizedSlashes.split("/").pop() ?? "";

  // 制御文字 (0x00-0x1F, 0x7F) および Windows 禁止文字を除去
  let cleaned = "";
  for (const ch of base) {
    const code = ch.charCodeAt(0);
    if (code <= 0x1f || code === 0x7f) continue;
    if ('<>:"/\\|?*'.includes(ch)) continue;
    cleaned += ch;
  }

  cleaned = cleaned.trim().replace(/[\s.]+$/g, "").trim();
  if (!cleaned || cleaned === "." || cleaned === "..") {
    throw new Fault("INVALID_FILENAME", 422);
  }

  // Windows 予約デバイス名（拡張子の前の語幹）を無害化
  const firstDot = cleaned.indexOf(".");
  const primaryStem = firstDot >= 0 ? cleaned.slice(0, firstDot) : cleaned;
  if (WINDOWS_RESERVED.test(primaryStem)) {
    cleaned = "_" + cleaned;
  }

  // 255 字超過時は拡張子を保って語幹を切り詰める
  if (cleaned.length > MAX_NAME_LEN) {
    const ext = extname(cleaned);
    const maxStem = Math.max(1, MAX_NAME_LEN - ext.length);
    const stem = cleaned.slice(0, cleaned.length - ext.length).slice(0, maxStem).replace(/[\s.]+$/g, "");
    cleaned = (stem || "file") + ext;
  }

  const ext = extname(cleaned).toLowerCase();
  if (!ext || !ACCEPTED_EXTENSIONS.has(ext)) {
    throw new Fault("UNSUPPORTED_EXTENSION", 422);
  }

  return cleaned;
}

/**
 * 同一 run 内で名前が衝突した場合に ` (2)` 形式で一意化する（CONTRACT §4）。
 */
export function deduplicateFileName(name: string, usedLower: Set<string>): string {
  const lower = name.toLowerCase();
  if (!usedLower.has(lower)) {
    usedLower.add(lower);
    return name;
  }
  const ext = extname(name);
  const stem = name.slice(0, name.length - ext.length);
  let n = 2;
  while (n < 1000) {
    const suffix = ` (${n})`;
    const maxStem = Math.max(1, MAX_NAME_LEN - ext.length - suffix.length);
    const candidate = stem.slice(0, maxStem) + suffix + ext;
    const key = candidate.toLowerCase();
    if (!usedLower.has(key)) {
      usedLower.add(key);
      return candidate;
    }
    n++;
  }
  throw new Fault("DUPLICATE_FILENAME", 422);
}

function assertSafeSegment(segment: string): void {
  if (
    !segment ||
    segment === "." ||
    segment === ".." ||
    segment.includes("/") ||
    segment.includes("\\") ||
    segment.includes("\0")
  ) {
    throw new Fault("PATH_OUTSIDE_STAGING", 422);
  }
}

export function toPublicAttachment(record: StoredAttachment): Attachment {
  return {
    id: record.id,
    threadId: record.threadId,
    runId: record.runId,
    name: record.name,
    size: record.size,
    sha256: record.sha256,
    createdAt: record.createdAt,
  };
}

export class AttachmentStaging {
  private readonly root: string;
  private readonly limits: AttachmentLimits;
  private readonly now: () => number;

  constructor(
    private readonly db: Store,
    stagingDir: string,
    opts?: { limits?: Partial<AttachmentLimits>; now?: () => number },
  ) {
    this.root = resolve(stagingDir);
    this.limits = {
      maxFiles: opts?.limits?.maxFiles ?? ATTACH_LIMITS.maxFiles,
      maxFileBytes: opts?.limits?.maxFileBytes ?? ATTACH_LIMITS.maxFileBytes,
      maxTotalBytes: opts?.limits?.maxTotalBytes ?? ATTACH_LIMITS.maxTotalBytes,
    };
    this.now = opts?.now ?? Date.now;
  }

  private ensureRoot(): string {
    if (!existsSync(this.root)) {
      mkdirSync(this.root, { recursive: true });
    }
    if (lstatSync(this.root).isSymbolicLink()) {
      throw new Fault("SYMLINK_REJECTED", 422);
    }
    return realpathSync.native(this.root);
  }

  /**
   * 対象パスがステージング領域内に収まり、途中にシンボリックリンクを含まないことを検証する。
   */
  verifyContainedPath(...segments: string[]): string {
    const rootReal = this.ensureRoot();
    for (const seg of segments) assertSafeSegment(seg);
    const candidate = resolve(rootReal, ...segments);
    const rel = relative(rootReal, candidate);
    if (!rel || rel.startsWith("..") || isAbsolute(rel)) {
      throw new Fault("PATH_OUTSIDE_STAGING", 422);
    }
    let current = rootReal;
    for (const part of rel.split(sep)) {
      current = join(current, part);
      if (existsSync(current)) {
        if (lstatSync(current).isSymbolicLink()) {
          throw new Fault("SYMLINK_REJECTED", 422);
        }
      }
    }
    return candidate;
  }

  listDrafts(threadId: string): Attachment[] {
    return this.db
      .all<StoredAttachment>("attachment")
      .filter((a) => a.threadId === threadId && a.runId === null)
      .map(toPublicAttachment);
  }

  /**
   * ストリームから直接ディスクへ書き込みつつ、サイズ上限・合計上限・0 バイト・重複を検証する。
   */
  async stageStream(
    threadId: string,
    rawFileName: string,
    body: ReadableStream<Uint8Array> | null,
    declaredSize?: number,
  ): Promise<Attachment> {
    this.db.need("thread", threadId);
    const safeName = sanitizeFileName(rawFileName);
    const drafts = this.db
      .all<StoredAttachment>("attachment")
      .filter((a) => a.threadId === threadId && a.runId === null);

    if (drafts.length >= this.limits.maxFiles) {
      throw new Fault("TOO_MANY_FILES", 422);
    }
    if (drafts.some((d) => d.name.toLowerCase() === safeName.toLowerCase())) {
      throw new Fault("DUPLICATE_FILENAME", 422);
    }

    const existingTotal = drafts.reduce((sum, d) => sum + d.size, 0);
    if (declaredSize !== undefined && Number.isFinite(declaredSize)) {
      if (declaredSize === 0) throw new Fault("EMPTY_FILE", 422);
      if (declaredSize > this.limits.maxFileBytes) {
        throw new Fault("FILE_TOO_LARGE", 422);
      }
      if (existingTotal + declaredSize > this.limits.maxTotalBytes) {
        throw new Fault("TOTAL_SIZE_EXCEEDED", 422);
      }
    }

    if (!body) {
      throw new Fault("EMPTY_FILE", 422);
    }

    const id = uid();
    const dirPath = this.verifyContainedPath(threadId, id);
    mkdirSync(dirPath, { recursive: true });
    const filePath = this.verifyContainedPath(threadId, id, safeName);

    const hasher = createHash("sha256");
    const handle = await open(filePath, "wx");
    let handleClosed = false;
    let totalBytes = 0;

    const closeHandle = async () => {
      if (handleClosed) return;
      handleClosed = true;
      await handle.close().catch(() => undefined);
    };

    const cleanupFile = async () => {
      await closeHandle();
      try {
        rmSync(dirPath, { recursive: true, force: true });
      } catch {
        // best-effort cleanup
      }
    };

    const reader = body.getReader();
    try {
      while (true) {
        const { done, value } = await reader.read();
        if (done) break;
        if (!value || value.byteLength === 0) continue;
        totalBytes += value.byteLength;
        if (totalBytes > this.limits.maxFileBytes) {
          await reader.cancel().catch(() => undefined);
          throw new Fault("FILE_TOO_LARGE", 422);
        }
        if (existingTotal + totalBytes > this.limits.maxTotalBytes) {
          await reader.cancel().catch(() => undefined);
          throw new Fault("TOTAL_SIZE_EXCEEDED", 422);
        }
        hasher.update(value);
        await handle.write(value);
      }
      await closeHandle();
    } catch (err) {
      await cleanupFile();
      throw err;
    }

    if (totalBytes === 0) {
      await cleanupFile();
      throw new Fault("EMPTY_FILE", 422);
    }

    // 書き込み直後にもシンボリックリンクと封じ込めを再確認
    this.verifyContainedPath(threadId, id, safeName);
    const digestHex = hasher.digest("hex");

    const record: StoredAttachment = {
      id,
      threadId,
      runId: null,
      name: safeName,
      size: totalBytes,
      sha256: digestHex,
      createdAt: this.now(),
      relPath: join(threadId, id, safeName),
    };

    try {
      this.db.tx(() => {
        // 並行アップロードによる上限・重複の最終検証
        const currentDrafts = this.db
          .all<StoredAttachment>("attachment")
          .filter((a) => a.threadId === threadId && a.runId === null);
        if (currentDrafts.length >= this.limits.maxFiles) {
          throw new Fault("TOO_MANY_FILES", 422);
        }
        if (
          currentDrafts.some(
            (d) => d.name.toLowerCase() === safeName.toLowerCase(),
          )
        ) {
          throw new Fault("DUPLICATE_FILENAME", 422);
        }
        const sumBytes =
          currentDrafts.reduce((acc, d) => acc + d.size, 0) + totalBytes;
        if (sumBytes > this.limits.maxTotalBytes) {
          throw new Fault("TOTAL_SIZE_EXCEEDED", 422);
        }
        this.db.put("attachment", record);
        this.db.event("attachment.updated", { threadId, id });
      });
    } catch (err) {
      await cleanupFile();
      throw err;
    }

    return toPublicAttachment(record);
  }

  /**
   * テスト・内部利用向けのバッファ版ステージング。
   */
  async stageBuffer(
    threadId: string,
    rawFileName: string,
    data: Uint8Array,
  ): Promise<Attachment> {
    const stream = new ReadableStream<Uint8Array>({
      start(controller) {
        if (data.byteLength > 0) controller.enqueue(data);
        controller.close();
      },
    });
    return this.stageStream(threadId, rawFileName, stream, data.byteLength);
  }

  /**
   * 下書き添付を削除する（run 確定済みの添付は削除不可）。
   */
  deleteDraft(id: string): { id: string } {
    const record = this.db.need<StoredAttachment>("attachment", id);
    if (record.runId !== null) {
      throw new Fault("ATTACHMENT_IN_USE", 409);
    }
    const dirPath = this.verifyContainedPath(record.threadId, record.id);
    this.db.tx(() => {
      this.db.del("attachment", id);
      this.db.event("attachment.updated", {
        threadId: record.threadId,
        id,
        removed: true,
      });
    });
    rmSync(dirPath, { recursive: true, force: true });
    return { id };
  }

  /**
   * run 作成時に下書き添付 ID 群を検証し、当該 run へ確定紐付けする（tx 内で呼ぶ想定）。
   */
  bindToRun(
    threadId: string,
    runId: string,
    attachmentIds: readonly string[],
  ): StoredAttachment[] {
    if (attachmentIds.length === 0) return [];
    if (attachmentIds.length > this.limits.maxFiles) {
      throw new Fault("TOO_MANY_FILES", 422);
    }

    const seenIds = new Set<string>();
    const records: StoredAttachment[] = [];
    let totalBytes = 0;

    for (const id of attachmentIds) {
      if (seenIds.has(id)) throw new Fault("DUPLICATE_ATTACHMENT_ID", 422);
      seenIds.add(id);

      const rec = this.db.get<StoredAttachment>("attachment", id);
      if (!rec || rec.threadId !== threadId) {
        throw new Fault("ATTACHMENT_NOT_FOUND", 422);
      }
      if (rec.runId !== null) {
        throw new Fault("ATTACHMENT_IN_USE", 409);
      }
      if (rec.size <= 0) throw new Fault("EMPTY_FILE", 422);
      if (rec.size > this.limits.maxFileBytes) {
        throw new Fault("FILE_TOO_LARGE", 422);
      }
      totalBytes += rec.size;
      if (totalBytes > this.limits.maxTotalBytes) {
        throw new Fault("TOTAL_SIZE_EXCEEDED", 422);
      }

      const fullPath = this.verifyContainedPath(rec.threadId, rec.id, rec.name);
      if (!existsSync(fullPath)) {
        throw new Fault("ATTACHMENT_MISSING_ON_DISK", 422);
      }
      records.push(rec);
    }

    // 同一 run 内で一意名を保証（重複時は " (2)"）
    const usedNames = new Set<string>();
    const bound: StoredAttachment[] = [];
    for (const rec of records) {
      const uniqueName = deduplicateFileName(rec.name, usedNames);
      const updated: StoredAttachment = { ...rec, name: uniqueName, runId };
      this.db.put("attachment", updated);
      bound.push(updated);
    }
    return bound;
  }

  /**
   * run に紐づくステージング済み添付の実パスを解決する（必要に応じてファイル名絞り込み）。
   */
  resolveForRun(
    runId: string,
    filterNames?: readonly string[],
  ): StagedAttachment[] {
    const all = this.db
      .all<StoredAttachment>("attachment")
      .filter((a) => a.runId === runId);

    const allowed = filterNames ? new Set(filterNames) : null;
    const out: StagedAttachment[] = [];
    for (const rec of all) {
      if (allowed && !allowed.has(rec.name)) continue;
      const segments = rec.relPath.split(/[\\/]/).filter(Boolean);
      const fullPath = this.verifyContainedPath(...segments);
      if (!existsSync(fullPath)) {
        throw new Fault("ATTACHMENT_MISSING_ON_DISK", 422);
      }
      out.push({ name: rec.name, path: fullPath });
    }
    return out;
  }

  /**
   * スレッド削除時に当該スレッドの全添付レコードとステージングディレクトリを削除する。
   */
  removeThread(threadId: string): void {
    const items = this.db
      .all<StoredAttachment>("attachment")
      .filter((a) => a.threadId === threadId);
    for (const item of items) {
      this.db.del("attachment", item.id);
    }
    if (existsSync(this.root)) {
      const threadDir = this.verifyContainedPath(threadId);
      rmSync(threadDir, { recursive: true, force: true });
    }
  }

  /**
   * 終了後 7 日超の run に属するステージングファイルを清掃する（CONTRACT §4）。
   */
  cleanupExpired(
    closedRuns: readonly { id: string; finishedAt: number | null }[],
    maxAgeMs = 7 * 24 * 3600 * 1000,
  ): number {
    const cutoff = this.now() - maxAgeMs;
    const expiredRunIds = new Set(
      closedRuns
        .filter((r) => r.finishedAt !== null && r.finishedAt < cutoff)
        .map((r) => r.id),
    );
    if (expiredRunIds.size === 0) return 0;

    let removed = 0;
    for (const rec of this.db.all<StoredAttachment>("attachment")) {
      if (rec.runId && expiredRunIds.has(rec.runId)) {
        if (existsSync(this.root)) {
          try {
            const dirPath = this.verifyContainedPath(rec.threadId, rec.id);
            if (existsSync(dirPath)) {
              rmSync(dirPath, { recursive: true, force: true });
              removed++;
            }
          } catch {
            // skip invalid path
          }
        }
      }
    }
    return removed;
  }
}
