import { DatabaseSync } from "node:sqlite";
import { randomUUID, createHash } from "node:crypto";
import { eventSchemas, type EventName } from "@hub/contracts";

export const uid = () => randomUUID();

export const hash = (s: string) => createHash("sha256").update(s).digest("hex");

export type FaultStatus = 400 | 401 | 403 | 404 | 409 | 422 | 429 | 500 | 503;

export class Fault extends Error {
  constructor(
    public code: string,
    public status: FaultStatus = 409,
    public current?: unknown,
  ) {
    super(code);
  }
}

export interface EventRow {
  id: number;
  kind: string;
  body: string;
}

export class Store {
  db: DatabaseSync;

  constructor(file: string) {
    this.db = new DatabaseSync(file);
    this.db.exec(`PRAGMA journal_mode=WAL; PRAGMA busy_timeout=5000;
 CREATE TABLE IF NOT EXISTS objects(kind TEXT,id TEXT,body TEXT,PRIMARY KEY(kind,id));
 CREATE TABLE IF NOT EXISTS events(id INTEGER PRIMARY KEY AUTOINCREMENT,kind TEXT,body TEXT);`);
  }

  put<T extends { id: string }>(kind: string, item: T): T {
    this.db
      .prepare(
        "INSERT INTO objects VALUES(?,?,?) ON CONFLICT(kind,id) DO UPDATE SET body=excluded.body",
      )
      .run(kind, item.id, JSON.stringify(item));
    return item;
  }

  get<T>(kind: string, id: string): T | undefined {
    const row = this.db
      .prepare("SELECT body FROM objects WHERE kind=? AND id=?")
      .get(kind, id);
    return row ? (JSON.parse(String(row.body)) as T) : undefined;
  }

  need<T>(kind: string, id: string): T {
    const value = this.get<T>(kind, id);
    if (!value) throw new Fault("NOT_FOUND", 404);
    return value;
  }

  all<T>(kind: string): T[] {
    return this.db
      .prepare("SELECT body FROM objects WHERE kind=? ORDER BY rowid")
      .all(kind)
      .map((r) => JSON.parse(String(r.body)) as T);
  }

  del(kind: string, id: string): void {
    this.db.prepare("DELETE FROM objects WHERE kind=? AND id=?").run(kind, id);
  }

  delKind(kind: string): number {
    const res = this.db.prepare("DELETE FROM objects WHERE kind=?").run(kind);
    return Number(res.changes ?? 0);
  }

  tx<T>(work: () => T): T {
    if (this.db.isTransaction) return work();
    this.db.exec("BEGIN IMMEDIATE");
    try {
      const out = work();
      this.db.exec("COMMIT");
      return out;
    } catch (e) {
      this.db.exec("ROLLBACK");
      throw e;
    }
  }

  event(kind: EventName, body: object): void {
    this.db
      .prepare("INSERT INTO events(kind,body) VALUES(?,?)")
      .run(kind, JSON.stringify(eventSchemas[kind].parse({ ...body, v: 1 })));
    const n = this.cursor();
    if (n % 1000 === 0) {
      this.db.prepare("DELETE FROM events WHERE id<=?").run(n - 10000);
    }
  }

  cursor(): number {
    return Number(
      this.db.prepare("SELECT max(id) n FROM events").get()?.n ?? 0,
    );
  }

  canReplay(id: number): boolean {
    const first = Number(
      this.db.prepare("SELECT min(id) n FROM events").get()?.n ?? 1,
    );
    return id >= first - 1 && id <= this.cursor();
  }

  since(id: number): EventRow[] {
    return this.db
      .prepare("SELECT id, kind, body FROM events WHERE id>? ORDER BY id LIMIT 200")
      .all(id)
      .map((r) => ({
        id: Number(r.id),
        kind: String(r.kind),
        body: String(r.body),
      }));
  }
}
