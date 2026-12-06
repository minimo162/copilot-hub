import {
  existsSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  renameSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { dirname, join } from "node:path";
import {
  CANONICAL_FILES,
  manualProposal,
  memoryDecision,
  memoryProposalsSchema,
  type CanonicalFile,
  type Conflict,
  type FileEntry,
  type ManualProposalInput,
  type MemoryDecisionInput,
  type MemoryFileResponse,
  type MemoryListResponse,
  type MemoryOverview,
  type MemoryProposal,
  type MemoryProposalDecisionResponse,
  type MemoryProposalStatus,
} from "@hub/contracts";
import { Fault, hash, type Store, uid } from "../db/store";
import type { MemoryInjection, MemoryPort, SessionKind } from "../ports";
import {
  buildMemoryInjection,
  loadMemoryBudgets,
  type MemoryBudgetConfig,
} from "./inject";
import {
  applyProposalItems,
  computeLineDiff,
  countLines,
  extractDateFromFormattedLine,
  parseEntries,
  type ProposalItemSpec,
} from "./parser";
import {
  allowedName,
  CANONICAL_SEEDS,
  canonicalFileName,
  digest,
  expected,
  INITIAL_FOLDERS,
  localDateString,
  localTimestampCompact,
  MAX_VERSION_BACKUPS,
  norm,
  resolveSafePath,
  SCAN_FOLDERS,
} from "./paths";

export interface MemoryServiceOptions {
  now?: () => Date;
}

interface DiskSnapshot {
  path: string;
  existed: boolean;
  content: string;
}

function parseVersionKey(name: string, stem: string): [string, number] | null {
  const prefix = `archive/versions/${stem}_`;
  if (!name.startsWith(prefix) || !name.endsWith(".md")) return null;
  const body = name.slice(prefix.length, -3);
  const m = /^(\d{8}-\d{6})(?:-(\d+))?$/.exec(body);
  if (!m) return null;
  return [m[1], m[2] ? Number(m[2]) : 1];
}

export class MemoryService implements MemoryPort {
  private readonly budgets: MemoryBudgetConfig;
  private readonly now: () => Date;

  constructor(
    public readonly db: Store,
    public readonly root: string,
    public readonly configDir: string,
    options?: MemoryServiceOptions,
  ) {
    this.now = options?.now ?? (() => new Date());
    this.budgets = loadMemoryBudgets(configDir);

    if (!db.get("meta", "device")) {
      db.put("meta", { id: "device", name: uid().slice(0, 8) });
    }
    for (const issue of db.all<{ id: string }>("importIssue")) {
      db.del("importIssue", issue.id);
    }

    for (const folder of INITIAL_FOLDERS) {
      this.localOperation(folder, () => {
        const dir = dirname(this.safePath(`${folder}/placeholder.md`));
        mkdirSync(dir, { recursive: true });
      });
    }

    for (const [name, text] of Object.entries(CANONICAL_SEEDS)) {
      this.localOperation(name, () => {
        const path = this.safePath(name);
        if (!db.get("deletedFile", name) && !existsSync(path)) {
          writeFileSync(path, text, "utf8");
        }
      });
    }

    const scan = (folder: string) => {
      const folderPath = join(this.root, folder);
      if (!existsSync(folderPath)) return;
      this.safePath(`${folder}/placeholder.md`);
      for (const entry of readdirSync(folderPath, { withFileTypes: true })) {
        const name = `${folder}/${entry.name}`;
        if (entry.isDirectory()) {
          this.localOperation(name, () => scan(name));
        } else if (!entry.isFile() || !allowedName(name)) {
          db.put("importIssue", { id: name, reason: "INVALID_PATH" });
        } else if (
          !db.get<{ pending: boolean }>("deletedFile", name)?.pending &&
          !this.find(name)
        ) {
          try {
            const fullPath = this.safePath(name);
            this.record(
              name,
              readFileSync(fullPath, "utf8"),
              !(name in CANONICAL_SEEDS),
            );
          } catch {
            db.put("importIssue", { id: name, reason: "LOCAL_READ_FAILED" });
          }
        }
      }
    };

    for (const folder of SCAN_FOLDERS) {
      if (folder === "curator" && !existsSync(join(this.root, folder))) {
        continue;
      }
      this.localOperation(folder, () => scan(folder));
    }

    this.flush();
  }

  private localOperation(name: string, work: () => void): void {
    try {
      work();
    } catch (e) {
      this.db.put("importIssue", {
        id: name,
        reason: e instanceof Fault ? e.code : "LOCAL_FILE_FAILED",
      });
    }
  }

  safePath(name: string): string {
    return resolveSafePath(this.root, name);
  }

  list(): FileEntry[] {
    return this.db.all<FileEntry>("file");
  }

  find(name: string): FileEntry | undefined {
    return this.list().find((f) => f.name === name);
  }

  flushFile(f: FileEntry): void {
    const p = this.safePath(f.name);
    mkdirSync(dirname(p), { recursive: true });
    if (existsSync(p) && readFileSync(p, "utf8") === f.text) return;
    const tmp = `${p}.${uid()}.tmp`;
    writeFileSync(tmp, f.text, "utf8");
    renameSync(tmp, p);
  }

  flush(): void {
    for (const { id, pending } of this.db.all<{ id: string; pending: boolean }>(
      "deletedFile",
    )) {
      if (pending) {
        this.localOperation(id, () => {
          rmSync(this.safePath(id), { force: true });
          this.db.put("deletedFile", { id, pending: false });
        });
      }
    }
    for (const f of this.list()) {
      if (allowedName(f.name)) {
        this.localOperation(f.name, () => this.flushFile(f));
      }
    }
  }

  private commitFilesOnDisk(writes: readonly FileEntry[], deletes: readonly string[]): void {
    const writeTargets = writes.map((f) => ({
      entry: f,
      path: this.safePath(f.name),
    }));
    const deleteTargets = deletes.map((name) => ({
      name,
      path: this.safePath(name),
    }));

    const snapshots = new Map<string, DiskSnapshot>();
    const capture = (path: string) => {
      if (snapshots.has(path)) return;
      if (existsSync(path)) {
        snapshots.set(path, {
          path,
          existed: true,
          content: readFileSync(path, "utf8"),
        });
      } else {
        snapshots.set(path, { path, existed: false, content: "" });
      }
    };

    for (const t of writeTargets) capture(t.path);
    for (const t of deleteTargets) capture(t.path);

    try {
      for (const t of writeTargets) {
        this.flushFile(t.entry);
      }
      for (const t of deleteTargets) {
        rmSync(t.path, { force: true });
        this.db.put("deletedFile", { id: t.name, pending: false });
      }
    } catch (err) {
      for (const snap of snapshots.values()) {
        try {
          if (snap.existed) {
            mkdirSync(dirname(snap.path), { recursive: true });
            const tmp = `${snap.path}.${uid()}.rollback.tmp`;
            writeFileSync(tmp, snap.content, "utf8");
            renameSync(tmp, snap.path);
          } else {
            rmSync(snap.path, { force: true });
          }
        } catch {
          // Best-effort rollback of filesystem state
        }
      }
      throw err;
    }
  }

  record(name: string, text: string, dirty = true, etag = ""): FileEntry {
    if (!allowedName(name)) throw new Fault("INVALID_PATH", 422);
    const normalized = norm(text);
    const previous = this.find(name);
    return this.db.tx(() => {
      this.db.del("deletedFile", name);
      return this.db.put("file", {
        id: previous?.id ?? uid(),
        name,
        text: normalized,
        dirty,
        etag,
        updated:
          previous?.text === normalized
            ? previous.updated
            : this.now().toISOString(),
      });
    });
  }

  inject(query: string, scope: SessionKind): MemoryInjection {
    const files = new Map<CanonicalFile, FileEntry>();
    for (const target of CANONICAL_FILES) {
      const entry = this.find(canonicalFileName(target));
      if (entry) files.set(target, entry);
    }
    return buildMemoryInjection(files, query, scope, this.budgets);
  }

  private nextInboxFileName(now: Date): string {
    const seq = (this.db.get<{ n: number }>("meta", "sequence")?.n ?? 0) + 1;
    const device = this.db.need<{ id: string; name: string }>("meta", "device");
    this.db.put("meta", { id: "sequence", n: seq });
    const date = localDateString(now);
    return `inbox/${date}_${device.name}-${String(seq).padStart(5, "0")}.md`;
  }

  private formatInboxContent(
    target: CanonicalFile,
    run: { id: string; threadId: string },
    entries: readonly MemoryProposal["items"][number][],
    createdIso: string,
  ): string {
    const lines: string[] = [
      `# 記憶候補（${target}）`,
      "",
      `- run: ${run.id}`,
      `- thread: ${run.threadId}`,
      `- created: ${createdIso}`,
      "",
    ];
    for (const item of entries) {
      lines.push(item.formattedLine);
      if (item.op === "update" && item.match) {
        lines.push(`  - op: update / match: ${item.match}`);
      } else {
        lines.push(`  - op: ${item.op}`);
      }
      if (item.reason) {
        lines.push(`  - reason: ${item.reason}`);
      }
    }
    return lines.join("\n") + "\n";
  }

  registerProposals(
    run: { id: string; threadId: string },
    raw: unknown,
  ): MemoryProposal[] {
    const parsed = memoryProposalsSchema.safeParse(raw);
    if (!parsed.success) {
      throw new Fault("INVALID_MEMORY_PROPOSAL", 422, parsed.error.issues);
    }
    if (parsed.data.length === 0) return [];

    const grouped = new Map<CanonicalFile, ProposalItemSpec[]>();
    for (const item of parsed.data) {
      const list = grouped.get(item.target) ?? [];
      list.push(item);
      grouped.set(item.target, list);
    }

    const now = this.now();
    const today = localDateString(now);
    const nowIso = now.toISOString();
    const nowMs = now.getTime();

    return this.db.tx(() => {
      const created: MemoryProposal[] = [];
      const writes: FileEntry[] = [];

      for (const [target, groupItems] of grouped.entries()) {
        const fileName = canonicalFileName(target);
        const current = this.find(fileName);
        if (!current) throw new Fault("CANONICAL_REQUIRED", 500);

        const applied = applyProposalItems(current.text, groupItems, today);
        const inboxName = this.nextInboxFileName(now);
        const inboxText = this.formatInboxContent(
          target,
          run,
          applied.entries,
          nowIso,
        );
        const inboxEntry = this.record(inboxName, inboxText, true, "");
        writes.push(inboxEntry);

        const id = uid();
        const proposal: MemoryProposal = {
          id,
          source: "run",
          runId: run.id,
          threadId: run.threadId,
          target,
          fileName,
          inboxFile: inboxName,
          items: applied.entries,
          base: current.text,
          baseHash: digest(current.text),
          proposedText: applied.proposedText,
          expectedHash: expected(id, current.text, applied.proposedText),
          diff: computeLineDiff(current.text, applied.proposedText),
          status: "pending",
          conflict: applied.conflict,
          createdAt: nowMs,
          decidedAt: null,
        };

        this.db.put("proposal", proposal);
        this.db.event("memory.proposal", { id: proposal.id, status: "pending" });
        created.push(proposal);
      }

      this.commitFilesOnDisk(writes, []);
      return created;
    });
  }

  createManualProposal(input: ManualProposalInput): MemoryProposal {
    const parsed = manualProposal.parse(input);
    const fileName = canonicalFileName(parsed.target);
    const current = this.find(fileName);
    if (!current) throw new Fault("NOT_FOUND", 404);

    const currentHash = digest(current.text);
    if (currentHash !== parsed.baseHash) {
      throw new Fault("BASE_CHANGED", 409, {
        name: current.name,
        text: current.text,
        hash: currentHash,
        updated: current.updated,
      });
    }

    const proposedText = norm(parsed.proposedText);
    const id = uid();
    const proposal: MemoryProposal = {
      id,
      source: "manual",
      runId: null,
      threadId: null,
      target: parsed.target,
      fileName,
      inboxFile: null,
      items: [],
      base: current.text,
      baseHash: currentHash,
      proposedText,
      expectedHash: expected(id, current.text, proposedText),
      diff: computeLineDiff(current.text, proposedText),
      status: "pending",
      conflict: false,
      createdAt: this.now().getTime(),
      decidedAt: null,
    };

    return this.db.tx(() => {
      this.db.put("proposal", proposal);
      this.db.event("memory.proposal", { id: proposal.id, status: "pending" });
      return proposal;
    });
  }

  private proposalDate(p: MemoryProposal): string {
    for (const item of p.items) {
      const found = extractDateFromFormattedLine(item.formattedLine);
      if (found) return found;
    }
    return localDateString(new Date(p.createdAt));
  }

  private rebaseProposal(p: MemoryProposal, currentText: string): MemoryProposal {
    const normalizedCurrent = norm(currentText);
    const newBaseHash = digest(normalizedCurrent);

    if (p.source === "manual") {
      return {
        ...p,
        base: normalizedCurrent,
        baseHash: newBaseHash,
        expectedHash: expected(p.id, normalizedCurrent, p.proposedText),
        diff: computeLineDiff(normalizedCurrent, p.proposedText),
      };
    }

    const date = this.proposalDate(p);
    const specs: ProposalItemSpec[] = p.items.map((item) => ({
      target: item.target,
      category: item.category,
      op: item.op,
      match: item.match,
      line: item.line,
      reason: item.reason,
    }));
    const applied = applyProposalItems(normalizedCurrent, specs, date);
    return {
      ...p,
      items: applied.entries,
      base: normalizedCurrent,
      baseHash: newBaseHash,
      proposedText: applied.proposedText,
      expectedHash: expected(p.id, normalizedCurrent, applied.proposedText),
      diff: computeLineDiff(normalizedCurrent, applied.proposedText),
      conflict: applied.conflict,
    };
  }

  private nextVersionBackupName(target: CanonicalFile, now: Date): string {
    const stem = target.replace(/\.md$/, "");
    const stamp = localTimestampCompact(now);
    const baseName = `archive/versions/${stem}_${stamp}.md`;
    if (!this.find(baseName)) return baseName;
    for (let seq = 2; seq < 10000; seq++) {
      const candidate = `archive/versions/${stem}_${stamp}-${String(seq).padStart(2, "0")}.md`;
      if (!this.find(candidate)) return candidate;
    }
    return `archive/versions/${stem}_${stamp}-${uid().slice(0, 6)}.md`;
  }

  private pruneOldVersions(target: CanonicalFile): string[] {
    const stem = target.replace(/\.md$/, "");
    const versions: { entry: FileEntry; key: [string, number] }[] = [];
    for (const f of this.list()) {
      const key = parseVersionKey(f.name, stem);
      if (key) versions.push({ entry: f, key });
    }
    versions.sort((a, b) => {
      if (a.key[0] !== b.key[0]) return a.key[0].localeCompare(b.key[0]);
      return a.key[1] - b.key[1];
    });
    const excessCount = versions.length - MAX_VERSION_BACKUPS;
    if (excessCount <= 0) return [];
    const removedNames: string[] = [];
    for (const { entry } of versions.slice(0, excessCount)) {
      this.db.del("file", entry.id);
      this.db.put("deletedFile", { id: entry.name, pending: true });
      removedNames.push(entry.name);
    }
    return removedNames;
  }

  private moveInboxToArchive(
    inboxFile: string,
    decision: "approved" | "rejected",
    decidedIso: string,
  ): { written: FileEntry | null; deleted: string | null } {
    const existing = this.find(inboxFile);
    if (!existing) return { written: null, deleted: null };

    const relName = inboxFile.startsWith("inbox/")
      ? inboxFile.slice("inbox/".length)
      : inboxFile;
    let archiveName = `archive/${relName}`;
    if (this.find(archiveName)) {
      archiveName = `archive/${relName.replace(/\.md$/, "")}-${uid().slice(0, 6)}.md`;
    }

    const archivedText =
      existing.text.trimEnd() +
      `\n\n---\n- decision: ${decision}\n- decidedAt: ${decidedIso}\n`;
    const archivedEntry = this.record(archiveName, archivedText, true, "");
    this.db.del("file", existing.id);
    this.db.put("deletedFile", { id: inboxFile, pending: true });
    return { written: archivedEntry, deleted: inboxFile };
  }

  decideProposal(
    id: string,
    input: MemoryDecisionInput,
  ): MemoryProposalDecisionResponse {
    const parsed = memoryDecision.parse(input);
    const p = this.db.need<MemoryProposal>("proposal", id);

    if (p.status !== "pending") {
      throw new Fault("PROPOSAL_CLOSED", 409, p);
    }

    const currentFile = this.find(p.fileName);
    if (!currentFile) throw new Fault("NOT_FOUND", 404);

    if (parsed.decision === "reject") {
      if (parsed.expectedHash !== p.expectedHash) {
        throw new Fault("DIFF_CHANGED", 409, p);
      }
      const now = this.now();
      const nowIso = now.toISOString();
      const nowMs = now.getTime();

      return this.db.tx(() => {
        const writes: FileEntry[] = [];
        const deletes: string[] = [];

        if (p.inboxFile) {
          const moved = this.moveInboxToArchive(p.inboxFile, "rejected", nowIso);
          if (moved.written) writes.push(moved.written);
          if (moved.deleted) deletes.push(moved.deleted);
        }

        const updated: MemoryProposal = {
          ...p,
          status: "rejected",
          decidedAt: nowMs,
        };
        this.db.put("proposal", updated);
        this.db.event("memory.proposal", { id: p.id, status: "rejected" });
        this.commitFilesOnDisk(writes, deletes);
        return { id: p.id, status: "rejected" as const };
      });
    }

    // Approve path: first verify current canonical file hash.
    const currentHash = digest(currentFile.text);
    if (currentHash !== p.baseHash) {
      const rebased = this.db.tx(() => {
        const next = this.rebaseProposal(p, currentFile.text);
        this.db.put("proposal", next);
        this.db.event("memory.proposal", { id: next.id, status: "pending" });
        return next;
      });
      throw new Fault("DIFF_CHANGED", 409, rebased);
    }

    if (
      parsed.expectedHash !== p.expectedHash ||
      expected(p.id, currentFile.text, p.proposedText) !== parsed.expectedHash
    ) {
      throw new Fault("DIFF_CHANGED", 409, p);
    }

    // Apply optional item edits (line, op, removed) and recompute expectedHash.
    let finalItems = p.items;
    let finalProposedText = p.proposedText;
    let finalDiff = p.diff;
    let finalExpectedHash = p.expectedHash;
    let finalConflict = p.conflict;

    if (parsed.items !== undefined && parsed.items.length > 0) {
      const overrideMap = new Map<number, (typeof parsed.items)[number]>();
      for (const ov of parsed.items) {
        if (overrideMap.has(ov.index) || ov.index >= p.items.length) {
          throw new Fault("INVALID_INPUT", 422);
        }
        overrideMap.set(ov.index, ov);
      }

      const nextSpecs: ProposalItemSpec[] = [];
      for (const orig of p.items) {
        const ov = overrideMap.get(orig.index);
        if (ov?.removed) continue;
        const nextOp = ov?.op ?? orig.op;
        const nextLine = ov?.line ?? orig.line;
        nextSpecs.push({
          target: orig.target,
          category: orig.category,
          op: nextOp,
          match: nextOp === "update" ? orig.match : undefined,
          line: nextLine,
          reason: orig.reason,
        });
      }

      const applied = applyProposalItems(
        currentFile.text,
        nextSpecs,
        this.proposalDate(p),
      );
      finalItems = applied.entries;
      finalProposedText = applied.proposedText;
      finalDiff = computeLineDiff(currentFile.text, finalProposedText);
      finalExpectedHash = expected(p.id, currentFile.text, finalProposedText);
      finalConflict = applied.conflict;
    }

    const now = this.now();
    const nowIso = now.toISOString();
    const nowMs = now.getTime();

    return this.db.tx(() => {
      // Re-verify inside transaction under BEGIN IMMEDIATE
      const freshProposal = this.db.need<MemoryProposal>("proposal", id);
      if (freshProposal.status !== "pending") {
        throw new Fault("PROPOSAL_CLOSED", 409, freshProposal);
      }
      const freshFile = this.find(p.fileName);
      if (!freshFile || digest(freshFile.text) !== currentHash) {
        throw new Fault("DIFF_CHANGED", 409, freshProposal);
      }

      const writes: FileEntry[] = [];
      const deletes: string[] = [];

      const backupName = this.nextVersionBackupName(p.target, now);
      const backupEntry = this.record(backupName, freshFile.text, true, "");
      writes.push(backupEntry);

      const pruned = this.pruneOldVersions(p.target);
      deletes.push(...pruned);

      const updatedCanonical = this.record(
        freshFile.name,
        finalProposedText,
        true,
        freshFile.etag,
      );
      writes.push(updatedCanonical);

      if (p.inboxFile) {
        const moved = this.moveInboxToArchive(p.inboxFile, "approved", nowIso);
        if (moved.written) writes.push(moved.written);
        if (moved.deleted) deletes.push(moved.deleted);
      }

      const finalized: MemoryProposal = {
        ...p,
        items: finalItems,
        proposedText: finalProposedText,
        expectedHash: finalExpectedHash,
        diff: finalDiff,
        conflict: finalConflict,
        status: "approved",
        decidedAt: nowMs,
      };
      this.db.put("proposal", finalized);
      this.db.event("memory.proposal", { id: p.id, status: "approved" });
      this.db.event("memory.changed", { name: freshFile.name });

      this.commitFilesOnDisk(writes, deletes);
      return { id: p.id, status: "approved" as const };
    });
  }

  recordConflict(
    f: Pick<FileEntry, "id" | "text" | "name">,
    remote: string,
    etag: string,
    localMissing = false,
  ): Conflict {
    const normalizedLocal = norm(f.text);
    const normalizedRemote = norm(remote);
    return this.db.put("conflict", {
      id: f.id,
      fileId: f.id,
      name: f.name,
      localMissing,
      remoteDeleted: !etag,
      local: normalizedLocal,
      remote: normalizedRemote,
      etag,
      expectedHash: hash(expected(f.id, normalizedLocal, normalizedRemote) + etag),
      diff: computeLineDiff(normalizedLocal, normalizedRemote),
    });
  }

  resolveConflict(
    id: string,
    choice: "local" | "remote",
    expectedHash: string,
    etag: string,
  ): void {
    const c = this.db.need<Conflict>("conflict", id);
    const f = this.db.get<FileEntry>("file", id);
    if (
      (c.localMissing ? Boolean(this.find(c.name ?? "")) : !f) ||
      c.expectedHash !== expectedHash ||
      c.etag !== etag ||
      hash(expected(id, f?.text ?? "", c.remote) + etag) !== expectedHash
    ) {
      throw new Fault("DIFF_CHANGED", 409, c);
    }

    const writes: FileEntry[] = [];
    const deletes: string[] = [];
    let changedCanonicalName: string | null = null;

    if (c.localMissing) {
      if (choice === "remote" && c.name) {
        const entry = this.record(c.name, c.remote, false, etag);
        writes.push(entry);
        if (c.name.startsWith("canonical/")) changedCanonicalName = c.name;
      } else if (c.name) {
        this.db.put("ignoredRemote", { id: c.name, etag });
      }
    } else if (c.remoteDeleted && choice === "remote" && f) {
      const archiveBackup = this.record(
        `archive/conflict-${uid().slice(0, 8)}-${f.name.split("/").pop() ?? "file.md"}`,
        c.local,
        true,
        "",
      );
      writes.push(archiveBackup);
      this.db.put("deletedFile", { id: f.name, pending: true });
      this.db.del("file", id);
      deletes.push(f.name);
      for (const prop of this.db
        .all<MemoryProposal>("proposal")
        .filter((prop) => prop.fileName === f.name && prop.status === "pending")) {
        this.db.put("proposal", {
          ...prop,
          status: "rejected",
          decidedAt: this.now().getTime(),
        });
      }
    } else if (f) {
      if (!c.remoteDeleted) {
        const losingText = choice === "local" ? c.remote : c.local;
        const archiveBackup = this.record(
          `archive/conflict-${uid().slice(0, 8)}-${f.name.split("/").pop() ?? "file.md"}`,
          losingText,
          true,
          "",
        );
        writes.push(archiveBackup);
      }
      const nextText = choice === "local" ? c.local : c.remote;
      const updated = this.record(f.name, nextText, choice === "local", etag);
      writes.push(updated);
      if (f.name.startsWith("canonical/")) changedCanonicalName = f.name;
    }

    this.db.del("conflict", id);
    if (changedCanonicalName) {
      this.db.event("memory.changed", { name: changedCanonicalName });
    }
    this.commitFilesOnDisk(writes, deletes);
  }

  getOverview(sync: MemoryOverview["sync"]): MemoryOverview {
    const allFiles = this.list();
    const byName = new Map(allFiles.map((f) => [f.name, f]));

    const files = CANONICAL_FILES.map((target) => {
      const name = canonicalFileName(target);
      const entry = byName.get(name);
      const text = entry?.text ?? "";
      return {
        name,
        hash: digest(text),
        lines: countLines(text),
        updated: entry?.updated ?? "",
        dirty: entry?.dirty ?? false,
      };
    });

    let inbox = 0;
    let archive = 0;
    for (const f of allFiles) {
      if (f.name.startsWith("inbox/")) inbox++;
      else if (f.name.startsWith("archive/")) archive++;
    }

    const pending = this.db
      .all<MemoryProposal>("proposal")
      .filter((p) => p.status === "pending").length;

    return {
      files,
      inbox,
      archive,
      pending,
      sync,
    };
  }

  getFile(name: string): MemoryFileResponse {
    if (!allowedName(name)) throw new Fault("INVALID_PATH", 422);
    const entry = this.find(name);
    if (!entry) throw new Fault("NOT_FOUND", 404);
    return {
      name: entry.name,
      text: entry.text,
      hash: digest(entry.text),
      updated: entry.updated,
      entries: parseEntries(entry.text),
    };
  }

  listFolder(folder: "inbox" | "archive"): MemoryListResponse {
    const prefix = `${folder}/`;
    const files = this.list()
      .filter((f) => f.name.startsWith(prefix))
      .sort((a, b) => {
        if (b.updated !== a.updated) return b.updated.localeCompare(a.updated);
        return b.name.localeCompare(a.name);
      })
      .map((f) => ({
        name: f.name,
        updated: f.updated,
        lines: countLines(f.text),
      }));
    return { files };
  }

  listProposals(status?: MemoryProposalStatus | "all"): MemoryProposal[] {
    const all = this.db.all<MemoryProposal>("proposal");
    const filtered =
      !status || status === "all"
        ? all
        : all.filter((p) => p.status === status);
    return [...filtered].sort((a, b) => b.createdAt - a.createdAt);
  }
}
