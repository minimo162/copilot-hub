import type {
  Conflict,
  FileEntry,
  Settings,
  SyncInitFoldersResponse,
  SyncIssue,
  SyncMode,
  SyncState,
  SyncStatusResponse,
} from "@hub/contracts";
import { CDP } from "../cdp/client";
import {
  legacySyncFolders,
  memoryFolders,
  SP,
  type SharePointClient,
} from "../cdp/sharepoint";
import { Fault, type Store } from "../db/store";
import { allowedName, digest } from "./paths";
import type { MemoryService } from "./service";

export interface SyncServiceOptions {
  connect?: <T>(
    settings: Settings,
    work: (sp: SharePointClient) => Promise<T>,
  ) => Promise<T>;
  pollIntervalMs?: number;
  now?: () => number;
}

export class SyncService {
  private busy = false;
  private timer?: ReturnType<typeof setInterval>;
  private readonly connector: <T>(
    settings: Settings,
    work: (sp: SharePointClient) => Promise<T>,
  ) => Promise<T>;
  private readonly pollIntervalMs: number;
  private readonly now: () => number;

  constructor(
    public readonly db: Store,
    public readonly memory: MemoryService,
    public readonly settings: () => Settings,
    options?: SyncServiceOptions,
  ) {
    this.pollIntervalMs = options?.pollIntervalMs ?? 500;
    this.now = options?.now ?? (() => Date.now());
    this.connector =
      options?.connect ??
      (async <T>(
        s: Settings,
        work: (sp: SharePointClient) => Promise<T>,
      ): Promise<T> => {
        const tab = await CDP.connect(s, s.site);
        try {
          return await work(new SP(tab, s));
        } finally {
          tab.close();
        }
      });

    if (this.syncState().status === "running") {
      this.syncChange({ status: "queued" });
    }
  }

  mode(): SyncMode {
    return this.settings().site ? "sharepoint" : "local";
  }

  isBusy(): boolean {
    return this.busy;
  }

  syncState(): SyncState {
    return (
      this.db.get<SyncState>("sync", "sync") ?? {
        id: "sync",
        status: "idle",
        last: 0,
        reason: "",
        next: 0,
      }
    );
  }

  syncChange(patch: Partial<SyncState>): SyncState {
    return this.db.tx(() => {
      const next = this.db.put("sync", { ...this.syncState(), ...patch });
      this.db.event("sync.status", {
        mode: this.mode(),
        status: next.status,
        last: next.last,
        reason: next.reason,
        next: next.next,
        conflicts: this.db.all<Conflict>("conflict").length,
        pending: this.pendingCount(),
      });
      return next;
    });
  }

  private pendingCount(): number {
    return this.memory.list().filter((f) => f.dirty || !f.etag).length;
  }

  status(): SyncStatusResponse {
    const state = this.syncState();
    return {
      ...state,
      mode: this.mode(),
      conflicts: this.db.all<Conflict>("conflict"),
      pending: this.pendingCount(),
    };
  }

  start(): void {
    if (this.timer) return;
    if (this.settings().site) {
      this.syncChange({ status: "queued", next: 0 });
    }
    this.timer = setInterval(() => {
      void this.tick().catch(() => {
        // Errors are recorded in syncState inside tick()
      });
    }, this.pollIntervalMs);
    this.timer.unref();
  }

  stop(): void {
    if (this.timer) {
      clearInterval(this.timer);
      this.timer = undefined;
    }
  }

  private requireConfigured(): Settings {
    const s = this.settings();
    if (!s.site) {
      throw new Fault("SYNC_NOT_CONFIGURED", 409);
    }
    return s;
  }

  trigger(): SyncState {
    this.requireConfigured();
    const state = this.syncState();
    if (state.status === "running") return state;
    return this.syncChange({ status: "queued", next: 0, reason: "" });
  }

  async initFolders(): Promise<SyncInitFoldersResponse> {
    const s = this.requireConfigured();
    if (this.busy) throw new Fault("SYNC_BUSY", 409);
    this.busy = true;
    try {
      return await this.connector(s, (sp) => sp.initFolders());
    } finally {
      this.busy = false;
    }
  }

  async resolveConflict(
    id: string,
    choice: "local" | "remote",
    expectedHash: string,
    etag: string,
  ): Promise<void> {
    const s = this.requireConfigured();
    if (this.busy) throw new Fault("SYNC_BUSY", 409);
    this.busy = true;
    try {
      const c = this.db.need<Conflict>("conflict", id);
      const f = this.db.get<FileEntry>("file", id) ?? {
        name: c.name ?? "",
        id,
        text: "",
      };
      if (c.expectedHash !== expectedHash || c.etag !== etag) {
        throw new Fault("DIFF_CHANGED", 409, c);
      }

      const remote = (await this.connector(s, (sp) =>
        this.readOptional(sp, f.name),
      )) ?? { text: "", etag: "" };

      if (c.localMissing && !remote.etag) {
        this.db.tx(() => {
          this.db.del("conflict", id);
          this.syncChange({});
        });
        throw new Fault("DIFF_CHANGED", 409);
      }

      if (remote.etag !== etag || digest(remote.text) !== digest(c.remote)) {
        const fresh = this.db.tx(() => {
          const updated = this.memory.recordConflict(
            f,
            remote.text,
            remote.etag,
            c.localMissing,
          );
          this.syncChange({});
          return updated;
        });
        throw new Fault("DIFF_CHANGED", 409, fresh);
      }

      this.db.tx(() => {
        this.memory.resolveConflict(id, choice, expectedHash, etag);
        this.syncChange({ status: "queued", next: 0, reason: "" });
      });
    } finally {
      this.busy = false;
    }
  }

  async tick(): Promise<void> {
    if (this.busy) return;
    const s = this.settings();
    if (!s.site) return;

    const current = this.syncState();
    const now = this.now();
    if (current.status !== "queued" || current.next > now) return;

    this.busy = true;
    this.syncChange({ status: "running" });
    try {
      const issues = await this.connector(s, (sp) => this.sync(sp));
      this.syncChange({
        issues,
        status: issues.length > 0 ? "needs_attention" : "done",
        last: issues.length > 0 ? this.syncState().last : this.now(),
        reason: "",
      });
    } catch (e) {
      if (e instanceof Fault && e.code === "RETRY_AFTER") {
        const waitSec = Number(e.current) || 30;
        this.syncChange({
          status: "queued",
          next: this.now() + waitSec * 1000,
          reason: "RETRY_AFTER",
        });
      } else {
        this.syncChange({
          status: "needs_attention",
          reason: e instanceof Error ? e.message : "SYNC_FAILED",
        });
      }
    } finally {
      this.busy = false;
    }
  }

  private async readOptional(
    sp: SharePointClient,
    name: string,
  ): Promise<{ etag: string; text: string } | undefined> {
    try {
      return await sp.read(name);
    } catch (e) {
      if (e instanceof Fault && e.code === "SP_404") return undefined;
      throw e;
    }
  }

  async sync(sp: SharePointClient): Promise<SyncIssue[]> {
    const issues: SyncIssue[] = [];
    const recordIssue = (name: string, e: unknown) => {
      if (
        e instanceof Fault &&
        (e.code === "RETRY_AFTER" ||
          e.code === "AUTH_REQUIRED" ||
          e.code === "ACCOUNT_MISMATCH")
      ) {
        throw e;
      }
      issues.push({
        name,
        reason: e instanceof Error ? e.message : "SYNC_FAILED",
      });
    };

    const names = new Set(this.memory.list().map((f) => f.name));

    for (const folder of memoryFolders) {
      try {
        for (const name of await sp.names(folder, (skipped) =>
          issues.push({ name: skipped, reason: "INVALID_PATH" }),
        )) {
          names.add(name);
        }
      } catch (e) {
        if (folder === "canonical" && e instanceof Fault && e.code === "SP_404") {
          return [{ name: folder, reason: "INIT_MEMORY_FOLDERS" }];
        }
        recordIssue(folder, e);
      }
    }

    for (const folder of legacySyncFolders) {
      try {
        for (const name of await sp.names(folder, (skipped) =>
          issues.push({ name: skipped, reason: "INVALID_PATH" }),
        )) {
          names.add(name);
        }
      } catch (e) {
        if (e instanceof Fault && e.code === "SP_404") continue;
        recordIssue(folder, e);
      }
    }

    for (const conflict of this.db.all<Conflict>("conflict")) {
      if (conflict.localMissing && conflict.name) names.add(conflict.name);
    }

    for (const name of names) {
      try {
        if (!allowedName(name)) throw new Fault("INVALID_PATH", 422);
        this.memory.safePath(name);
        await this.syncFile(sp, name);
        const f = this.memory.find(name);
        if (f) {
          this.memory.flushFile(f);
          this.db.del("importIssue", name);
        }
      } catch (e) {
        recordIssue(name, e);
      }
    }

    for (const item of this.db.all<{ id: string; reason: string }>(
      "importIssue",
    )) {
      if (!issues.some((x) => x.name === item.id)) {
        issues.push({ name: item.id, reason: item.reason });
      }
    }

    return issues;
  }

  private async syncFile(sp: SharePointClient, name: string): Promise<void> {
    const remote = await this.readOptional(sp, name);
    const local = this.memory.find(name);

    if (!local) {
      if (name.startsWith("canonical/")) {
        const id = `new:${name}`;
        if (
          remote &&
          this.db.get<{ etag: string }>("ignoredRemote", name)?.etag !==
            remote.etag
        ) {
          this.memory.recordConflict(
            { id, name, text: "" },
            remote.text,
            remote.etag,
            true,
          );
        } else {
          this.db.del("conflict", id);
        }
      } else if (remote) {
        this.memory.record(name, remote.text, false, remote.etag);
      }
      return;
    }

    if (remote && digest(remote.text) === digest(local.text)) {
      this.memory.record(name, local.text, false, remote.etag);
      this.db.del("conflict", local.id);
      return;
    }

    if (remote && this.db.get("conflict", local.id)) {
      this.memory.recordConflict(local, remote.text, remote.etag);
      return;
    }

    if (remote && !local.dirty && !name.startsWith("canonical/")) {
      this.memory.record(name, remote.text, false, remote.etag);
      return;
    }

    if (remote && (remote.etag !== local.etag || !local.dirty)) {
      this.memory.recordConflict(local, remote.text, remote.etag);
      return;
    }

    if (!remote && (local.etag || this.db.get("conflict", local.id))) {
      this.memory.recordConflict(local, "", "");
      return;
    }

    try {
      await sp.write(name, local.text, remote?.etag ?? "");
    } catch (e) {
      if (!(e instanceof Fault && e.code === "SP_412")) throw e;
    }

    const after = await sp.read(name);
    const current = this.memory.find(name);
    if (!current) return;

    if (digest(after.text) !== digest(local.text)) {
      this.memory.recordConflict(current, after.text, after.etag);
    } else {
      this.memory.record(
        name,
        current.text,
        current.text !== local.text,
        after.etag,
      );
    }
  }
}
