import {
  mkdirSync,
  readFileSync,
  writeFileSync,
  renameSync,
  existsSync,
  readdirSync,
  lstatSync,
  rmSync,
} from "node:fs";
import { dirname, join, relative, sep } from "node:path";
import { diffLines } from "diff";
import { Fault, Store, hash, uid } from "../db/store";
export const norm = (s: string) =>
  s
    .replace(/^\uFEFF/, "")
    .replace(/\r\n?/g, "\n")
    .normalize("NFC");
export const digest = (s: string) => hash(norm(s));
export const expected = (id: string, base: string, next: string) =>
  hash(JSON.stringify([id, digest(base), digest(next)]));
import type { FileEntry, Proposal, Conflict } from "@hub/contracts";
export type { FileEntry, Proposal, Conflict } from "@hub/contracts";
export function allowedName(name: string) {
  const parts = name.split("/");
  return (
    /^(canonical|archive|inbox|curator)\/[\p{L}\p{M}\p{N}_. /-]+\.md$/u.test(
      name,
    ) &&
    parts.every(
      (part) =>
        part &&
        !part.startsWith(".") &&
        !/[ .]$/.test(part) &&
        !/^(con|prn|aux|nul|com[1-9]|lpt[1-9])(?:\.|$)/i.test(part),
    )
  );
}
export class Library {
  constructor(
    public db: Store,
    public root: string,
  ) {
    if (!db.get("meta", "device"))
      db.put("meta", { id: "device", name: uid().slice(0, 8) });
    for (const issue of db.all<{ id: string }>("importIssue"))
      db.del("importIssue", issue.id);
    for (const folder of [
      "canonical",
      "inbox",
      "archive",
      "curator/references",
      "curator/reports",
    ])
      this.localOperation(folder, () => {
        const dir = dirname(this.safePath(folder + "/placeholder.md"));
        mkdirSync(dir, { recursive: true });
      });
    const seeds: Record<string, string> = {
      "canonical/CONTEXT.md": "# 現状",
      "canonical/RULES.md": "# 恒常ルール",
      "canonical/INDEX.md": "# 索引",
      "curator/SKILL.md":
        "# 棚卸し\n記憶を1行1事実として点検し、失効候補と根拠を reports に記録する。正本変更は本人の承認を受ける。",
      "curator/references/expiration_logic.md":
        "# 失効判定\nA は明示的に撤回された事実、B は更新または期限を確認する候補、C は維持。判断根拠と出典を記録する。",
    };
    for (const [name, text] of Object.entries(seeds))
      this.localOperation(name, () => {
        const path = this.safePath(name);
        if (!db.get("deletedFile", name) && !existsSync(path))
          writeFileSync(path, text + "\n");
      });
    const scan = (folder: string) => {
      this.safePath(folder + "/placeholder.md");
      for (const entry of readdirSync(join(root, folder), {
        withFileTypes: true,
      })) {
        const name = folder + "/" + entry.name;
        if (entry.isDirectory()) this.localOperation(name, () => scan(name));
        else if (!entry.isFile() || !allowedName(name))
          db.put("importIssue", { id: name, reason: "INVALID_PATH" });
        else if (
          entry.isFile() &&
          allowedName(name) &&
          !db.get<{ pending: boolean }>("deletedFile", name)?.pending &&
          !this.find(name)
        ) {
          try {
            this.record(
              name,
              readFileSync(join(root, name), "utf8"),
              !(name in seeds),
            );
          } catch (e) {
            db.put("importIssue", { id: name, reason: "LOCAL_READ_FAILED" });
          }
        }
      }
    };
    for (const folder of ["canonical", "archive", "inbox", "curator"])
      this.localOperation(folder, () => scan(folder));
    this.flush();
  }
  private localOperation(name: string, work: () => void) {
    try {
      work();
    } catch (e) {
      this.db.put("importIssue", {
        id: name,
        reason: e instanceof Fault ? e.code : "LOCAL_FILE_FAILED",
      });
    }
  }
  flush() {
    for (const { id, pending } of this.db.all<{ id: string; pending: boolean }>(
      "deletedFile",
    ))
      if (pending)
        this.localOperation(id, () => {
          rmSync(this.safePath(id), { force: true });
          this.db.put("deletedFile", { id, pending: false });
        });
    for (const f of this.list()) {
      if (allowedName(f.name))
        this.localOperation(f.name, () => this.flushFile(f));
    }
  }
  safePath(name: string) {
    if (!allowedName(name)) throw new Fault("INVALID_PATH");
    let path = this.root;
    if (lstatSync(path, { throwIfNoEntry: false })?.isSymbolicLink())
      throw new Fault("INVALID_PATH");
    for (const part of name.split("/")) {
      path = join(path, part);
      if (lstatSync(path, { throwIfNoEntry: false })?.isSymbolicLink())
        throw new Fault("INVALID_PATH");
    }
    return path;
  }
  flushFile(f: FileEntry) {
    const p = this.safePath(f.name);
    if (relative(this.root, p).split(sep)[0] === "..")
      throw new Fault("INVALID_PATH");
    mkdirSync(dirname(p), { recursive: true });
    if (existsSync(p) && readFileSync(p, "utf8") === f.text) return;
    const tmp = p + "." + uid() + ".tmp";
    writeFileSync(tmp, f.text);
    renameSync(tmp, p);
  }
  list() {
    return this.db.all<FileEntry>("file");
  }
  find(name: string) {
    return this.list().find((f) => f.name === name);
  }
  record(name: string, text: string, dirty = true, etag = "") {
    if (!allowedName(name)) throw new Fault("INVALID_PATH");
    const previous = this.find(name);
    return this.db.tx(() => {
      this.db.del("deletedFile", name);
      const file = this.db.put("file", {
        id: previous?.id ?? uid(),
        name,
        text: norm(text),
        dirty,
        etag,
        updated:
          previous?.text === norm(text)
            ? previous.updated
            : new Date().toISOString(),
      });
      if (previous && previous.text !== file.text) {
        for (const p of this.db
          .all<Proposal>("proposal")
          .filter((p) => p.fileId === file.id && p.status === "pending")) {
          const updated = this.db.put("proposal", {
            ...p,
            base: file.text,
            expectedHash: expected(file.id, file.text, p.proposedText),
            diff: diffLines(file.text, p.proposedText),
          });
          this.db.event("memory.diff", updated);
        }
      }
      return file;
    });
  }
  propose(id: string, baseHash: string, text: string) {
    const f = this.db.need<FileEntry>("file", id);
    if (!f.name.startsWith("canonical/")) throw new Fault("READ_ONLY", 403);
    if (digest(f.text) !== baseHash) throw new Fault("BASE_CHANGED", 409, f);
    const p = this.db.put("proposal", {
      id: uid(),
      fileId: id,
      base: f.text,
      proposedText: norm(text),
      expectedHash: expected(id, f.text, text),
      diff: diffLines(f.text, norm(text)),
      status: "pending",
    });
    this.db.event("memory.diff", p);
    return p;
  }
  decide(id: string, action: string, h: string) {
    const p = this.db.need<Proposal>("proposal", id),
      f = this.db.need<FileEntry>("file", p.fileId);
    if (
      p.status !== "pending" ||
      h !== p.expectedHash ||
      expected(f.id, f.text, p.proposedText) !== h
    )
      throw new Fault("DIFF_CHANGED", 409, f);
    if (action === "approve") {
      this.record("archive/" + uid() + "-" + f.name.split("/").pop(), f.text);
      this.record(f.name, p.proposedText, true, f.etag);
    }
    this.db.put("proposal", { ...p, status: action });
    this.db.event("memory.diff", { id, action });
    return { id, action };
  }
  inbox(role: string, fact: string, runId: string) {
    const seq = (this.db.get<{ n: number }>("meta", "sequence")?.n ?? 0) + 1;
    const device = this.db.need<{ id: string; name: string }>("meta", "device");
    this.db.put("meta", { id: "sequence", n: seq });
    const now = new Date();
    const stamp = new Date(
      now.valueOf() - now.getTimezoneOffset() * 60000,
    ).toISOString();
    const name =
      "inbox/" +
      stamp.slice(0, 10) +
      "_" +
      role +
      "_" +
      device.name +
      "-" +
      String(seq).padStart(5, "0") +
      ".md";
    const f = this.record(
      name,
      "# " +
        role +
        "\n\n- 事実（" +
        stamp.slice(0, 16).replace("T", " ") +
        "）：" +
        fact +
        "\n",
    );
    this.db.put("candidate", { id: uid(), fileId: f.id, runId });
    return f;
  }
  conflict(
    f: Pick<FileEntry, "id" | "text" | "name">,
    remote: string,
    etag: string,
    localMissing = false,
  ) {
    return this.db.put("conflict", {
      id: f.id,
      fileId: f.id,
      name: f.name,
      localMissing,
      remoteDeleted: !etag,
      local: f.text,
      remote,
      etag,
      expectedHash: hash(expected(f.id, f.text, remote) + etag),
      diff: diffLines(f.text, remote),
    });
  }
  resolve(id: string, choice: string, h: string, etag: string) {
    const c = this.db.need<Conflict>("conflict", id),
      f = this.db.get<FileEntry>("file", id);
    if (
      (c.localMissing ? !!this.find(c.name!) : !f) ||
      c.expectedHash !== h ||
      c.etag !== etag ||
      hash(expected(id, f?.text ?? "", c.remote) + etag) !== h
    )
      throw new Fault("DIFF_CHANGED", 409, c);
    if (c.localMissing) {
      if (choice === "remote") this.record(c.name!, c.remote, false, etag);
      else this.db.put("ignoredRemote", { id: c.name!, etag });
    } else if (c.remoteDeleted && choice === "remote") {
      this.record("archive/" + uid() + ".md", c.local);
      this.db.put("deletedFile", { id: f!.name, pending: true });
      this.db.del("file", id);
      for (const p of this.db
        .all<Proposal>("proposal")
        .filter((p) => p.fileId === id))
        this.db.del("proposal", p.id);
    } else {
      if (!c.remoteDeleted)
        this.record(
          "archive/" + uid() + ".md",
          choice === "local" ? c.remote : c.local,
        );
      this.record(
        f!.name,
        choice === "local" ? c.local : c.remote,
        choice === "local",
        etag,
      );
    }
    this.db.del("conflict", id);
    this.db.event("sync.status", { id, choice });
  }
}
