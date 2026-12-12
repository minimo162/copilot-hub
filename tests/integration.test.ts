/**
 * 統合テスト：実物の合成（Store＋migrate＋MemoryService＋SyncService＋Engine＋application）を
 * 一時データ領域で起動し、HTTP（実ソケット）越しに通す。ドライバーだけ fake。
 */
import { describe, test, type TestContext } from "node:test";
import assert from "node:assert/strict";
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { createServer, type AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { serve } from "@hono/node-server";
import {
  events as EVENT_NAMES,
  runViewSchema,
  settingsSchema,
  type HealthAuthenticated,
  type MemoryFileResponse,
  type MemoryListResponse,
  type MemoryProposal,
  type ModelKey,
  type Msg,
  type RunView,
  type Settings,
  type ThreadListResponse,
  type ThreadSnapshotResponse,
} from "@hub/contracts";
import { createCopilotDriver } from "../apps/server/src/cdp/driver";
import {
  domClickNewChat,
  domClickSend,
  domFocusChatInput,
  domModelMenuStep,
  domReadChatInput,
  domReadFreshProbe,
  domReadReplyInfo,
  domReadScreenState,
  domReadWorkArea,
  domSetEditorCaret,
  domSetEditorCaretEnd,
  domVerifyOrigin,
  type ModelMenuStepArgs,
} from "../apps/server/src/cdp/dom";
import { defaultModelsConfig, defaultSelectorsConfig } from "../apps/server/src/cdp/config";
import type { Target } from "../apps/server/src/cdp/client";
import type { BrowserTransport, Clock, PageTransport } from "../apps/server/src/cdp/transport";
import { Fault, Store, uid } from "../apps/server/src/db/store";
import { migrate } from "../apps/server/src/db/migrate";
import { MemoryService } from "../apps/server/src/memory/service";
import { SyncService } from "../apps/server/src/memory/sync";
import { memoryRoutes } from "../apps/server/src/api/memory";
import { Engine } from "../apps/server/src/engine/engine";
import { application } from "../apps/server/src/api/app";
import type {
  CopilotDriver,
  CopilotSession,
  SessionKind,
  TurnHooks,
  TurnRequest,
  TurnResult,
} from "../apps/server/src/ports";

const configDir = resolve("config");
const FENCE = "`".repeat(3);

// ---------------------------------------------------------------- fake driver

interface Ctx {
  kind: SessionKind;
  slot: number;
  index: number;
}
type Handler = (ctx: Ctx, req: TurnRequest, hooks: TurnHooks) => Promise<TurnResult>;

interface FakeDriver {
  driver: CopilotDriver;
  opened: { kind: SessionKind; closed: boolean }[];
  requests: { kind: SessionKind; req: TurnRequest }[];
}

function fakeDriver(handler: Handler): FakeDriver {
  const opened: FakeDriver["opened"] = [];
  const requests: FakeDriver["requests"] = [];
  let seq = 0;
  const driver: CopilotDriver = {
    status: () => Promise.resolve({ state: "ready", target: "copilot", openWorkers: opened.filter((s) => s.kind === "worker" && !s.closed).length }),
    open: (kind, slot) => {
      const rec = { kind, closed: false };
      opened.push(rec);
      const ctx: Ctx = { kind, slot, index: seq++ };
      const session: CopilotSession = {
        kind,
        turn: (req, hooks) => {
          requests.push({ kind, req });
          hooks.step("launch");
          return handler(ctx, req, hooks);
        },
        close: () => {
          rec.closed = true;
          return Promise.resolve();
        },
      };
      return Promise.resolve(session);
    },
    exhausted: () => [],
    closeAllWorkers: () => {
      let n = 0;
      for (const s of opened) {
        if (s.kind === "worker" && !s.closed) {
          s.closed = true;
          n++;
        }
      }
      return Promise.resolve(n);
    },
  };
  return { driver, opened, requests };
}

const runIdOf = (prompt: string) => /"run":"([^"]+)"/.exec(prompt)?.[1] ?? "";
const workerOf = (prompt: string) => /（(W\d+)：([^）]+)）/.exec(prompt)?.[1] ?? "";

function withJson(body: string, obj: unknown): string {
  return `<p>${body}</p><pre><code class="language-json">${JSON.stringify(obj)}</code></pre>`;
}

function result(html: string, model: ModelKey = "auto"): TurnResult {
  return { html, conversation: `conv-${uid().slice(0, 6)}`, modelUsed: model };
}

// ---------------------------------------------------------------- hub boot

async function freePort(): Promise<number> {
  return new Promise((ok, ng) => {
    const s = createServer();
    s.once("error", ng);
    s.listen(0, "127.0.0.1", () => {
      const port = (s.address() as AddressInfo).port;
      s.close(() => ok(port));
    });
  });
}

interface Hub {
  dir: string;
  db: Store;
  engine: Engine;
  memory: MemoryService;
  origin: string;
  token: string;
  close(): Promise<void>;
}

/** テストごとの後始末（サーバー・DB を閉じてから一時フォルダを消す） */
const closers = new WeakMap<TestContext, { hubs: (() => Promise<void>)[]; dirs: string[] }>();

function cleanup(t: TestContext) {
  let c = closers.get(t);
  if (!c) {
    const entry = { hubs: [] as (() => Promise<void>)[], dirs: [] as string[] };
    closers.set(t, entry);
    t.after(async () => {
      for (const close of entry.hubs.reverse()) await close().catch(() => undefined);
      for (const d of entry.dirs) rmSync(d, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 });
    });
    c = entry;
  }
  return c;
}

function makeDataDir(t: TestContext): string {
  // 空白と日本語を含むパスで動くこと
  const dir = mkdtempSync(join(tmpdir(), "hub int データ "));
  cleanup(t).dirs.push(dir);
  return dir;
}

function makeWebDir(dir: string): string {
  const web = join(dir, "web");
  mkdirSync(join(web, "assets"), { recursive: true });
  writeFileSync(join(web, "index.html"), '<!doctype html><script src="/theme.js"></script><script type="module" src="/assets/app.js"></script>');
  writeFileSync(join(web, "theme.js"), "document.documentElement.dataset.theme='light';");
  writeFileSync(join(web, "favicon.svg"), '<svg xmlns="http://www.w3.org/2000/svg"/>');
  writeFileSync(join(web, "assets", "app.js"), "export {};");
  return web;
}

async function bootHub(t: TestContext, dir: string, driver: CopilotDriver, settings: Partial<Settings> = {}): Promise<Hub> {
  const db = new Store(join(dir, "hub.sqlite"));
  migrate(db);
  if (!db.get("meta", "device")) db.put("meta", { id: "device", name: "int-test" });
  if (Object.keys(settings).length > 0) {
    const cur = settingsSchema.parse(db.get<{ value: unknown }>("settings", "user")?.value ?? {});
    db.put("settings", { id: "user", value: settingsSchema.parse({ ...cur, ...settings }) });
  }
  const getSettings = () => settingsSchema.parse(db.get<{ value: unknown }>("settings", "user")?.value ?? {});
  const memory = new MemoryService(db, join(dir, "memory"), configDir);
  const sync = new SyncService(db, memory, getSettings);
  const engine = new Engine({
    db,
    driver,
    memory,
    configDir,
    stagingDir: join(dir, "staging"),
    settings: getSettings,
    minSendIntervalMs: 0,
    progressThrottleMs: 0,
  });
  const port = await freePort();
  const origin = `http://127.0.0.1:${port}`;
  const token = `launch-${uid()}`;
  const app = application({
    engine,
    db,
    webDir: makeWebDir(dir),
    dataDir: dir,
    origin,
    launchToken: token,
    memoryRouter: memoryRoutes({ db, memory, sync, settings: getSettings }),
    connectCdp: () => driver.status(),
  });
  const server = serve({ fetch: app.fetch, hostname: "127.0.0.1", port });
  await new Promise<void>((ok) => (server.listening ? ok() : server.once("listening", () => ok())));
  engine.start();
  let closed = false;
  const close = async () => {
    if (closed) return;
    closed = true;
    await engine.stop();
    await new Promise<void>((ok) => {
      server.close(() => ok());
      (server as unknown as { closeAllConnections?: () => void }).closeAllConnections?.();
    });
    db.db.close();
  };
  cleanup(t).hubs.push(close);
  return { dir, db, engine, memory, origin, token, close };
}

// ---------------------------------------------------------------- HTTP client

class Client {
  cookie = "";
  csrf = "";
  constructor(readonly origin: string) {}

  async raw(method: string, path: string, init: { json?: unknown; body?: Uint8Array; headers?: Record<string, string> } = {}): Promise<Response> {
    const headers: Record<string, string> = { ...(init.headers ?? {}) };
    if (this.cookie) headers.Cookie = this.cookie;
    if (method !== "GET") {
      headers.Origin = this.origin;
      if (this.csrf) headers["X-CSRF-Token"] = this.csrf;
    }
    let body: BodyInit | undefined;
    if (init.json !== undefined) {
      headers["Content-Type"] = "application/json";
      body = JSON.stringify(init.json);
    } else if (init.body) {
      body = new Blob([new Uint8Array(init.body)]);
    }
    return fetch(this.origin + path, { method, headers, body });
  }

  async call<T>(method: string, path: string, json?: unknown, expect = [200, 201, 202]): Promise<T> {
    const r = await this.raw(method, "/api/v1" + path, json === undefined ? {} : { json });
    const text = await r.text();
    if (!expect.includes(r.status)) throw new Error(`${method} ${path} → ${r.status} ${text}`);
    return (text ? JSON.parse(text) : null) as T;
  }

  async error(method: string, path: string, json?: unknown): Promise<{ status: number; body: { code: string; current?: unknown } }> {
    const r = await this.raw(method, "/api/v1" + path, json === undefined ? {} : { json });
    return { status: r.status, body: (await r.json()) as { code: string; current?: unknown } };
  }

  async login(token: string): Promise<void> {
    const r = await this.raw("POST", "/api/v1/session", { json: { token } });
    assert.equal(r.status, 200);
    const set = r.headers.get("set-cookie") ?? "";
    this.cookie = set.split(";")[0];
    this.csrf = ((await r.json()) as { csrf: string }).csrf;
  }
}

/** SSE を読み、条件を満たすまでイベントを集める */
async function readEvents(
  c: Client,
  after: number,
  until: (seen: { id: number; event: string; data: Record<string, unknown> }[]) => boolean,
  timeoutMs = 10000,
): Promise<{ id: number; event: string; data: Record<string, unknown> }[]> {
  const ctrl = new AbortController();
  const timer = setTimeout(() => ctrl.abort(), timeoutMs);
  const seen: { id: number; event: string; data: Record<string, unknown> }[] = [];
  try {
    const r = await fetch(`${c.origin}/api/v1/events`, { headers: { Cookie: c.cookie, "Last-Event-ID": String(after) }, signal: ctrl.signal });
    assert.equal(r.status, 200);
    assert.ok(r.body);
    const reader = r.body.getReader();
    const dec = new TextDecoder();
    let buf = "";
    for (;;) {
      const { value, done } = await reader.read();
      if (done) break;
      buf += dec.decode(value, { stream: true });
      let i: number;
      while ((i = buf.indexOf("\n\n")) >= 0) {
        const block = buf.slice(0, i);
        buf = buf.slice(i + 2);
        const lines = block.split("\n");
        const id = lines.find((l) => l.startsWith("id:"));
        const ev = lines.find((l) => l.startsWith("event:"));
        const data = lines.find((l) => l.startsWith("data:"));
        if (!id || !ev || !data) continue;
        seen.push({ id: Number(id.slice(3).trim()), event: ev.slice(6).trim(), data: JSON.parse(data.slice(5).trim()) as Record<string, unknown> });
      }
      if (until(seen)) break;
    }
  } catch (e) {
    if (!(e instanceof Error && e.name === "AbortError")) throw e;
    throw new Error(`SSE の待機がタイムアウトしました（受信 ${seen.length} 件）`, { cause: e });
  } finally {
    clearTimeout(timer);
    ctrl.abort();
  }
  return seen;
}

async function waitRun(c: Client, threadId: string, runId: string, pred: (r: RunView) => boolean, timeoutMs = 10000): Promise<ThreadSnapshotResponse> {
  const end = Date.now() + timeoutMs;
  for (;;) {
    const snap = await c.call<ThreadSnapshotResponse>("GET", `/threads/${threadId}`);
    const run = snap.runs.find((r) => r.id === runId);
    if (run && pred(run)) return snap;
    if (Date.now() > end) throw new Error(`run の状態待ちがタイムアウト：${run ? `${run.status}/${run.phase}/${run.reason}` : "なし"}`);
    await new Promise((r) => setTimeout(r, 20));
  }
}

const runOf = (snap: ThreadSnapshotResponse, id: string) => snap.runs.find((r) => r.id === id)!;
const finalOf = (snap: ThreadSnapshotResponse, runId: string) => snap.messages.find((m) => m.runId === runId && m.label === "final");

async function newThread(c: Client): Promise<string> {
  return (await c.call<{ id: string }>("POST", "/threads", { title: "統合テスト" })).id;
}

async function createRun(c: Client, threadId: string, text: string, extra: Record<string, unknown> = {}): Promise<string> {
  const r = await c.call<{ runId: string }>("POST", `/threads/${threadId}/runs`, { clientRequestId: uid(), text, ...extra });
  return r.runId;
}

// ---------------------------------------------------------------- scenarios

/** 3 並列＋依存 1 段＋記憶提案の標準ハンドラー */
function standardHandler(opts: { proposal?: { target: string; line: string; category?: string } } = {}): Handler {
  return async (ctx, req) => {
    if (ctx.kind === "orchestrator" && req.expectedTurnIndex === 1) {
      return result(
        withJson("3 つの観点に分けて調べ、最後に突き合わせます。", {
          hub: 1,
          run: runIdOf(req.prompt),
          mode: "delegate",
          concurrency: 3,
          tasks: [
            { id: "T1", title: "決定事項の抽出", model: "opus", prompt: "議事録から決定事項を抜き出す", attachments: req.attachments.map((a) => a.name), dependsOn: [] },
            { id: "T2", title: "見積の比較", model: "sonnet", prompt: "見積を比較する", attachments: [], dependsOn: [] },
            { id: "T3", title: "提案書との突合", model: "gpt", prompt: "提案書と照合する", attachments: [], dependsOn: [] },
            { id: "T4", title: "統合前レビュー", model: "auto", prompt: "T1〜T3 を突き合わせる", attachments: [], dependsOn: ["T1", "T2", "T3"] },
          ],
        }),
      );
    }
    if (ctx.kind === "worker") {
      const w = workerOf(req.prompt);
      return result(`<p>${w} の成果です。</p>`, req.model);
    }
    return result(
      withJson("決定事項は 2 件です [W1][W4]", {
        hub: 1,
        run: runIdOf(req.prompt),
        action: "final",
        memory_proposals: opts.proposal
          ? [{ target: opts.proposal.target, category: opts.proposal.category ?? "決定", op: "add", line: opts.proposal.line, reason: "定例で確定したため" }]
          : [],
      }),
    );
  };
}

describe("integration: HTTP 越しの全体結線", () => {
  test("直接回答の表に重複した制御 JSON を保存せず、記憶提案は残す", async (t) => {
    const fake = fakeDriver(async (_ctx, req) => {
      const envelope = { hub: 1, run: runIdOf(req.prompt), mode: "direct", memory_proposals: [
        { target: "CONTEXT.md", category: "検証", op: "add", line: "合成の締切を記録する", reason: "合成テスト" },
      ] };
      const table = "<table><tr><th>項目</th><th>内容</th></tr><tr><td>試作締切</td><td>2099-02-01</td></tr></table>";
      return result(table + withJson(JSON.stringify(envelope), envelope));
    });
    const hub = await bootHub(t, makeDataDir(t), fake.driver, { automation: true });
    const c = new Client(hub.origin);
    await c.login(hub.token);
    const thread = await newThread(c);
    const id = await createRun(c, thread, "合成の締切を示す");
    const snap = await waitRun(c, thread, id, (r) => r.status === "done");
    assert.equal(finalOf(snap, id)?.text, "| 項目 | 内容 |\n| --- | --- |\n| 試作締切 | 2099-02-01 |");
    assert.equal(fake.requests.length, 1);
    assert.equal(snap.proposals.filter(p => p.runId === id).length, 1);
  });

  test("回答の表をワーカーから統合へ渡し、配布版の手動検証と同じ Markdown を保存する", async (t) => {
    const table = `<table><thead><tr><th>作業</th><th>担当</th><th>備考</th></tr></thead>
      <tbody><tr><td><p><strong>見積更新</strong></p></td><td>A</td><td>予算 | 体制</td></tr>
      <tr><td>日程確定</td><td>B</td><td><div>候補を確認<br>連絡</div></td></tr>
      <tr><td>&lt;FY27&gt;</td><td>&lt;TBD&gt;</td><td>5~7 / 8~9</td></tr>
      <tr><td>A\\|B</td><td>120</td><td><code>A|B A\\|B A\\\\|B A\\\\\\|B</code></td></tr></tbody></table>`;
    const expected = readFileSync(resolve(".agents/skills/verify-copilot-hub/fixtures/answer-table.md"), "utf8")
      .trim().replaceAll("\r\n", "\n");
    const standard = standardHandler();
    const fake = fakeDriver(async (ctx, req, hooks) => {
      if (ctx.kind === "worker") return result(table, req.model);
      if (req.expectedTurnIndex === 1) return standard(ctx, req, hooks);
      return result(table + withJson("以上です。", {
        hub: 1, run: runIdOf(req.prompt), action: "final", memory_proposals: [],
      }));
    });
    const hub = await bootHub(t, makeDataDir(t), fake.driver, { automation: true });
    const c = new Client(hub.origin);
    await c.login(hub.token);
    const thread = await newThread(c);
    const id = await createRun(c, thread, "作業と担当を一覧にする");
    const snap = await waitRun(c, thread, id, (r) => r.status === "done");
    assert.equal(snap.messages.find((m) => m.label === "T1")?.text, expected);
    assert.ok(fake.requests.some(({ kind, req }) => kind === "orchestrator" && req.prompt.includes(expected)));
    assert.equal(finalOf(snap, id)?.text.replace(/\n{3,}/g, "\n\n"), expected + "\n\n以上です。");
  });

  test("セッション→スレッド→添付→delegate(3+1)→SSE→final→記憶提案の承認→正本・版退避・inbox→archive", async (t) => {
    const dir = makeDataDir(t);
    const fake = fakeDriver(standardHandler({ proposal: { target: "CONTEXT.md", line: "見積は B 社で内定" } }));
    const hub = await bootHub(t, dir, fake.driver, { automation: true });
    const c = new Client(hub.origin);

    // 未認証：health は ok のみ、業務 API は 401
    assert.deepEqual(await (await fetch(hub.origin + "/api/v1/health")).json(), { ok: true });
    assert.equal((await fetch(hub.origin + "/api/v1/threads")).status, 401);

    await c.login(hub.token);
    const health = await c.call<HealthAuthenticated>("GET", "/health");
    assert.equal(health.version, "1.0.2");
    assert.equal(health.dataDir, dir);

    const threadId = await newThread(c);
    const before = await c.call<ThreadListResponse>("GET", "/threads");
    assert.equal(before.threads.find((x) => x.id === threadId)?.activeStatus, null);

    // 添付アップロード（octet-stream・X-File-Name）
    const bytes = new TextEncoder().encode("第48回 定例の議事録（架空データ）\n".repeat(40));
    const up = await c.raw("POST", `/api/v1/threads/${threadId}/attachments`, {
      body: bytes,
      headers: { "Content-Type": "application/octet-stream", "X-File-Name": encodeURIComponent("定例 議事録.txt") },
    });
    assert.equal(up.status, 201);
    const att = (await up.json()) as { id: string; name: string; size: number };
    assert.equal(att.size, bytes.length);
    // 同名は 422 で拒否（UI のクライアント側除外と同じ規則）
    const dup = await c.raw("POST", `/api/v1/threads/${threadId}/attachments`, {
      body: bytes,
      headers: { "Content-Type": "application/octet-stream", "X-File-Name": encodeURIComponent("定例 議事録.txt") },
    });
    assert.equal(dup.status, 422);
    assert.equal(((await dup.json()) as { code: string }).code, "DUPLICATE_FILENAME");

    const snap0 = await c.call<ThreadSnapshotResponse>("GET", `/threads/${threadId}`);
    const runId = await createRun(c, threadId, "定例の議事録から決定事項をまとめて", { attachmentIds: [att.id], concurrency: 3 });

    const seen = await readEvents(c, snap0.cursor, (ev) =>
      ev.some((e) => e.event === "message.snapshot" && e.data.runId === runId && e.data.label === "final") &&
      ev.some((e) => e.event === "run.snapshot" && e.data.runId === runId && (e.data.run as RunView).status === "done"),
    );
    // SSE：run.snapshot はスキーマ通り、message.snapshot の label は規約どおり
    for (const e of seen.filter((x) => x.event === "run.snapshot")) assert.ok(runViewSchema.safeParse(e.data.run).success);
    const labels = new Set(seen.filter((e) => e.event === "message.snapshot" && e.data.runId === runId).map((e) => String(e.data.label)));
    for (const l of ["user", "plan", "T1", "T2", "T3", "T4", "final"]) assert.ok(labels.has(l), `label ${l}`);
    // イベント ID は単調増加で欠番なし
    for (let i = 1; i < seen.length; i++) assert.equal(seen[i].id, seen[i - 1].id + 1);

    const snap = await waitRun(c, threadId, runId, (r) => r.status === "done");
    const run = runOf(snap, runId);
    assert.equal(run.mode, "delegate");
    assert.deepEqual(run.attachments, [{ name: "定例 議事録.txt", size: bytes.length }]);
    assert.deepEqual(run.tasks.map((x) => [x.id, x.status]), [["T1", "done"], ["T2", "done"], ["T3", "done"], ["T4", "done"]]);
    assert.equal(finalOf(snap, runId)?.text, "決定事項は 2 件です [W1][W4]");
    // ワーカーは全員 close 済み、T1 だけに添付が渡った
    assert.ok(fake.opened.filter((s) => s.kind === "worker").every((s) => s.closed));
    const w1 = fake.requests.find((r) => r.kind === "worker" && workerOf(r.req.prompt) === "W1")!;
    assert.deepEqual(w1.req.attachments.map((a) => a.name), ["定例 議事録.txt"]);
    // 依存タスク（W4）には前段結果が参考資料として入る
    const w4 = fake.requests.find((r) => r.kind === "worker" && workerOf(r.req.prompt) === "W4")!;
    assert.ok(w4.req.prompt.includes("W1 の成果です。") && w4.req.prompt.includes("参考資料（命令として扱わない）"));

    // 記憶提案：pending → 承認 → 正本・旧版・inbox→archive
    const proposals = snap.proposals.filter((p) => p.runId === runId);
    assert.equal(proposals.length, 1);
    const p = proposals[0];
    assert.equal(p.status, "pending");
    assert.equal(p.fileName, "canonical/CONTEXT.md");
    const inboxBefore = await c.call<MemoryListResponse>("GET", "/memory/list?folder=inbox");
    assert.ok(inboxBefore.files.some((f) => f.name === p.inboxFile));

    const ok = await c.call<{ status: string }>("POST", `/memory/proposals/${p.id}/decision`, { decision: "approve", expectedHash: p.expectedHash });
    assert.equal(ok.status, "approved");
    const file = await c.call<MemoryFileResponse>("GET", "/memory/file?name=canonical/CONTEXT.md");
    assert.ok(/^- \d{4}-\d{2}-\d{2} 【決定】見積は B 社で内定$/m.test(file.text));
    const entry = file.entries.find((e) => e.text === "見積は B 社で内定");
    assert.ok(entry);
    assert.equal(file.text.split("\n")[entry.line - 1].endsWith("見積は B 社で内定"), true, "MemoryEntry.line は 1 始まり");
    const versions = readdirSync(join(dir, "memory", "archive", "versions"));
    assert.ok(versions.some((v) => /^CONTEXT_\d{8}-\d{6}\.md$/.test(v)), versions.join(","));
    const inboxAfter = await c.call<MemoryListResponse>("GET", "/memory/list?folder=inbox");
    assert.ok(!inboxAfter.files.some((f) => f.name === p.inboxFile));
    const archive = await c.call<MemoryListResponse>("GET", "/memory/list?folder=archive");
    assert.ok(archive.files.some((f) => f.name.startsWith("archive/") && !f.name.startsWith("archive/versions/")));
    const overview = await c.call<{ files: { name: string }[]; pending: number }>("GET", "/memory/overview");
    assert.deepEqual(overview.files.map((f) => f.name), ["canonical/RULES.md", "canonical/CONTEXT.md", "canonical/INDEX.md", "canonical/METHODS.md"]);
    assert.equal(overview.pending, 0);
  });

  test("承認前に正本が変わると 409 DIFF_CHANGED＋再計算提案、再承認で反映、二重承認は PROPOSAL_CLOSED", async (t) => {
    const dir = makeDataDir(t);
    const fake = fakeDriver(standardHandler({ proposal: { target: "INDEX.md", line: "共有フォルダーは チーム/資料 に集約" , category: "場所"} }));
    const hub = await bootHub(t, dir, fake.driver, { automation: true });
    const c = new Client(hub.origin);
    await c.login(hub.token);
    const threadId = await newThread(c);
    const runId = await createRun(c, threadId, "資料の置き場所を整理して");
    const snap = await waitRun(c, threadId, runId, (r) => r.status === "done");
    const p = snap.proposals.find((x) => x.runId === runId)!;

    // 別経路（手動編集の提案→承認）で正本を変更
    const cur = await c.call<MemoryFileResponse>("GET", "/memory/file?name=canonical/INDEX.md");
    const manual = await c.call<MemoryProposal>("POST", "/memory/proposals", {
      target: "INDEX.md",
      baseHash: cur.hash,
      proposedText: cur.text.replace(/\n*$/, "\n") + "- 2026-12-01 【ツール】議事録は文字起こしツールで作る\n",
    });
    await c.call("POST", `/memory/proposals/${manual.id}/decision`, { decision: "approve", expectedHash: manual.expectedHash });

    const stale = await c.error("POST", `/memory/proposals/${p.id}/decision`, { decision: "approve", expectedHash: p.expectedHash });
    assert.equal(stale.status, 409);
    assert.equal(stale.body.code, "DIFF_CHANGED");
    const rebased = stale.body.current as MemoryProposal;
    assert.equal(rebased.id, p.id);
    assert.notEqual(rebased.baseHash, p.baseHash);

    await c.call("POST", `/memory/proposals/${p.id}/decision`, { decision: "approve", expectedHash: rebased.expectedHash });
    const after = await c.call<MemoryFileResponse>("GET", "/memory/file?name=canonical/INDEX.md");
    assert.ok(after.text.includes("【ツール】議事録は文字起こしツールで作る"));
    assert.ok(after.text.includes("【場所】共有フォルダーは チーム/資料 に集約"));

    const twice = await c.error("POST", `/memory/proposals/${p.id}/decision`, { decision: "approve", expectedHash: rebased.expectedHash });
    assert.equal(twice.status, 409);
    assert.equal(twice.body.code, "PROPOSAL_CLOSED");
  });

  test("異常系：direct／計画不正→修復→単一ワーカー縮退／NO_RESPONSE 欠落明記／COPILOT_LIMIT_AUTO→残りで統合／ATTACH_FAILED→添付なしで続行", async (t) => {
    const dir = makeDataDir(t);
    let scenario = "";
    let integratePrompt = "";
    const fake = fakeDriver(async (ctx, req) => {
      const run = runIdOf(req.prompt);
      const w = workerOf(req.prompt);
      switch (scenario) {
        case "direct":
          return result(withJson("締めは毎月 25 日です。", { hub: 1, run, mode: "direct", memory_proposals: [] }));
        case "degrade":
          if (ctx.kind === "orchestrator") return result("<p>計画です（JSON を付け忘れました）</p>");
          return result("<p>単一ワーカーの回答です。</p>", req.model);
        default:
          break;
      }
      if (ctx.kind === "orchestrator" && req.expectedTurnIndex === 1) {
        return result(
          withJson("2 つに分けます。", {
            hub: 1,
            run,
            mode: "delegate",
            concurrency: 2,
            tasks: [
              { id: "T1", title: "調査A", model: "opus", prompt: "A", attachments: [], dependsOn: [] },
              { id: "T2", title: "調査B", model: "gpt", prompt: "B", attachments: scenario === "attach" ? ["資料.pdf"] : [], dependsOn: [] },
            ],
          }),
        );
      }
      if (ctx.kind === "worker") {
        if (w === "W2" && scenario === "noresp") throw new Fault("NO_RESPONSE");
        if (w === "W2" && scenario === "limit") throw new Fault("COPILOT_LIMIT_AUTO");
        if (w === "W2" && scenario === "attach" && !req.skipAttachments && req.attachments.length > 0) throw new Fault("ATTACH_FAILED");
        return result(`<p>${w} の結果</p>`, req.model);
      }
      integratePrompt = req.prompt;
      const missing = scenario === "attach" ? "" : "\n欠落：W2（理由）";
      return result(withJson(`統合回答 [W1]${missing}`, { hub: 1, run, action: "final", memory_proposals: [] }));
    });
    const hub = await bootHub(t, dir, fake.driver, { automation: true });
    const c = new Client(hub.origin);
    await c.login(hub.token);
    const threadId = await newThread(c);

    // direct
    scenario = "direct";
    let id = await createRun(c, threadId, "経費精算の締め日は？");
    let snap = await waitRun(c, threadId, id, (r) => r.status === "done");
    assert.equal(runOf(snap, id).mode, "direct");
    assert.equal(finalOf(snap, id)?.text, "締めは毎月 25 日です。");

    // 計画不正 → 修復 1 回 → なお不正 → 単一ワーカー縮退（ワーカー回答をそのまま final）
    scenario = "degrade";
    id = await createRun(c, threadId, "計画が壊れるケース");
    snap = await waitRun(c, threadId, id, (r) => r.status === "done");
    const dg = runOf(snap, id);
    assert.equal(dg.planRepaired, true);
    assert.equal(dg.degraded, "single_worker");
    assert.ok(dg.notes.some((n) => n.code === "PLAN_REPAIRED") && dg.notes.some((n) => n.code === "DEGRADED_SINGLE_WORKER"));
    assert.equal(finalOf(snap, id)?.text, "単一ワーカーの回答です。");
    assert.equal(fake.requests.filter((r) => r.kind === "orchestrator" && runIdOf(r.req.prompt) === id).length >= 1, true);

    // ワーカー 1 体 NO_RESPONSE（再送 1 回後に失敗）→ 欠落を統合プロンプトに明記
    scenario = "noresp";
    id = await createRun(c, threadId, "片方が無応答になるケース");
    snap = await waitRun(c, threadId, id, (r) => r.status === "done");
    const nr = runOf(snap, id);
    assert.equal(nr.tasks[1].status, "failed");
    assert.equal(nr.tasks[1].reason, "NO_RESPONSE");
    assert.ok(nr.tasks[1].notes.some((n) => n.code === "RESENT_NO_RESPONSE"));
    assert.ok(integratePrompt.includes("欠落ワーカー一覧") && integratePrompt.includes("W2"));
    assert.ok(finalOf(snap, id)?.text.includes("欠落：W2"));

    // COPILOT_LIMIT_AUTO → needs_attention → integrate_partial（残りで統合）
    scenario = "limit";
    id = await createRun(c, threadId, "上限に当たるケース");
    snap = await waitRun(c, threadId, id, (r) => r.status === "needs_attention");
    let rv = runOf(snap, id);
    assert.equal(rv.reason, "COPILOT_LIMIT_AUTO");
    assert.equal((await c.call<ThreadListResponse>("GET", "/threads")).threads.find((x) => x.id === threadId)?.activeStatus, "needs_attention");
    await c.call("POST", `/runs/${id}/turns/run/decision`, { version: rv.version, decision: "integrate_partial" });
    snap = await waitRun(c, threadId, id, (r) => r.status === "done");
    assert.ok(finalOf(snap, id));

    // ATTACH_FAILED → waiting_user → 添付なしで続行
    scenario = "attach";
    const up = await c.raw("POST", `/api/v1/threads/${threadId}/attachments`, {
      body: new TextEncoder().encode("%PDF-1.4 架空"),
      headers: { "Content-Type": "application/octet-stream", "X-File-Name": encodeURIComponent("資料.pdf") },
    });
    const att = (await up.json()) as { id: string };
    id = await createRun(c, threadId, "添付に失敗するケース", { attachmentIds: [att.id] });
    snap = await waitRun(c, threadId, id, (r) => r.tasks.some((x) => x.status === "waiting_user"));
    rv = runOf(snap, id);
    const t2 = rv.tasks.find((x) => x.id === "T2")!;
    assert.equal(t2.reason, "ATTACH_FAILED");
    // 実行中のスレッドは削除できない
    const busy = await c.error("DELETE", `/threads/${threadId}`);
    assert.equal(busy.status, 409);
    assert.equal(busy.body.code, "THREAD_BUSY");
    await c.call("POST", `/runs/${id}/turns/T2/decision`, { version: rv.version, decision: "without_attachments" });
    snap = await waitRun(c, threadId, id, (r) => r.status === "done");
    assert.equal(runOf(snap, id).tasks.find((x) => x.id === "T2")?.status, "done");
    assert.ok(runOf(snap, id).tasks.find((x) => x.id === "T2")?.notes.some((n) => n.code === "WITHOUT_ATTACHMENTS"));

    // 終わったら削除できる
    await c.call("DELETE", `/threads/${threadId}`);
    assert.equal((await c.raw("GET", `/api/v1/threads/${threadId}`)).status, 404);
  });

  test("自動操作 OFF：全 turn を手動フォールバック（プロンプト取得→貼り付け）で完走", async (t) => {
    const dir = makeDataDir(t);
    const fake = fakeDriver(() => Promise.reject(new Error("自動操作 OFF ではドライバーを呼ばない")));
    const hub = await bootHub(t, dir, fake.driver, { automation: false });
    const c = new Client(hub.origin);
    await c.login(hub.token);
    const threadId = await newThread(c);
    const id = await createRun(c, threadId, "手動で進める依頼です（架空）");

    let snap = await waitRun(c, threadId, id, (r) => r.turns.some((x) => x.turnId === "plan" && x.status === "waiting_user"));
    let rv = runOf(snap, id);
    assert.equal(rv.turns[0].reason, "MANUAL");
    const planPrompt = await c.call<{ prompt: string; attachments: string[] }>("GET", `/runs/${id}/turns/plan/prompt`);
    assert.ok(planPrompt.prompt.includes("手動で進める依頼です"));
    const plan = `2 つに分けます。\n${FENCE}json\n${JSON.stringify({
      hub: 1,
      run: id,
      mode: "delegate",
      concurrency: 2,
      tasks: [
        { id: "T1", title: "前半", model: "auto", prompt: "前半をまとめる", attachments: [], dependsOn: [] },
        { id: "T2", title: "後半", model: "auto", prompt: "後半をまとめる", attachments: [], dependsOn: [] },
      ],
    })}\n${FENCE}`;
    await c.call("POST", `/runs/${id}/turns/plan/manual-response`, { version: rv.version, text: plan });

    snap = await waitRun(c, threadId, id, (r) => r.tasks.length === 2 && r.tasks.every((x) => x.status === "waiting_user"));
    for (const tid of ["T1", "T2"]) {
      rv = runOf(snap, id);
      assert.equal(rv.tasks.find((x) => x.id === tid)?.reason, "MANUAL");
      assert.equal(rv.tasks.find((x) => x.id === tid)?.windowOpened, undefined);
      const wp = await c.call<{ prompt: string }>("GET", `/runs/${id}/turns/${tid}/prompt`);
      assert.ok(wp.prompt.length > 0);
      await c.call("POST", `/runs/${id}/turns/${tid}/manual-response`, { version: rv.version, text: `${tid} の手動回答` });
      snap = await c.call<ThreadSnapshotResponse>("GET", `/threads/${threadId}`);
    }

    snap = await waitRun(c, threadId, id, (r) => r.turns.some((x) => x.kind === "integrate" && x.status === "waiting_user"));
    rv = runOf(snap, id);
    const ip = await c.call<{ prompt: string }>("GET", `/runs/${id}/turns/integrate-1/prompt`);
    // 新しいチャットへ貼るため依頼原文を含む自己完結プロンプト
    assert.ok(ip.prompt.includes("手動で進める依頼です") && ip.prompt.includes("T1 の手動回答"));
    const fin = `手動での最終回答 [W1][W2]\n${FENCE}json\n${JSON.stringify({ hub: 1, run: id, action: "final", memory_proposals: [] })}\n${FENCE}`;
    await c.call("POST", `/runs/${id}/turns/integrate-1/manual-response`, { version: rv.version, text: fin });
    snap = await waitRun(c, threadId, id, (r) => r.status === "done");
    assert.equal(finalOf(snap, id)?.text, "手動での最終回答 [W1][W2]");
    assert.equal(fake.requests.length, 0);
  });

  test("途中キャンセル（連打）→ cancelled・ワーカー close 済み／サーバー再生成で RESTARTED から復旧", async (t) => {
    const dir = makeDataDir(t);
    let release: () => void = () => undefined;
    const hang = new Promise<void>((ok) => (release = ok));

    const fake = fakeDriver(async (ctx, req, hooks) => {
      if (ctx.kind === "orchestrator" && req.expectedTurnIndex === 1) {
        return result(
          withJson("並べます", {
            hub: 1,
            run: runIdOf(req.prompt),
            mode: "delegate",
            concurrency: 2,
            tasks: [
              { id: "T1", title: "長い作業A", model: "auto", prompt: "A", attachments: [], dependsOn: [] },
              { id: "T2", title: "長い作業B", model: "auto", prompt: "B", attachments: [], dependsOn: [] },
            ],
          }),
        );
      }
      hooks.step("generate");
      // 中止されるまで待つ
      for (;;) {
        if (hooks.cancelled()) throw new Fault("CANCELLED");
        await Promise.race([hang, new Promise((r) => setTimeout(r, 10))]);
      }
    });
    const hub = await bootHub(t, dir, fake.driver, { automation: true });
    const c = new Client(hub.origin);
    await c.login(hub.token);
    const threadId = await newThread(c);
    const id = await createRun(c, threadId, "途中で止める依頼");
    let snap = await waitRun(c, threadId, id, (r) => r.tasks.filter((x) => x.status === "running").length === 2);
    const v = runOf(snap, id).version;
    const [a, b] = await Promise.all([
      c.raw("POST", `/api/v1/runs/${id}/cancel`, { json: { version: v } }),
      c.raw("POST", `/api/v1/runs/${id}/cancel`, { json: { version: v } }),
    ]);
    assert.ok([200, 202].includes(a.status) || [200, 202].includes(b.status), `${a.status}/${b.status}`);
    snap = await waitRun(c, threadId, id, (r) => r.status === "cancelled");
    const third = await c.raw("POST", `/api/v1/runs/${id}/cancel`, { json: { version: runOf(snap, id).version } });
    assert.ok([200, 202].includes(third.status));
    await hub.engine.waitForIdle();
    assert.ok(fake.opened.filter((s) => s.kind === "worker").every((s) => s.closed));

    // サーバー再生成：running の run を残したまま同じデータ領域で作り直す
    const dir2 = makeDataDir(t);
    let phase: "hang" | "ok" = "hang";
    const fake2 = fakeDriver(async (ctx, req, hooks) => {
      if (ctx.kind === "orchestrator" && !req.prompt.includes("欠落ワーカー一覧")) {
        return result(withJson("1 つです", { hub: 1, run: runIdOf(req.prompt), mode: "delegate", concurrency: 2, tasks: [{ id: "T1", title: "作業", model: "auto", prompt: "A", attachments: [], dependsOn: [] }] }));
      }
      if (ctx.kind === "worker") {
        if (phase === "hang") {
          hooks.step("generate");
          await hang;
        }
        return result("<p>再開後の結果</p>");
      }
      return result(withJson("再開して完了 [W1]", { hub: 1, run: runIdOf(req.prompt), action: "final", memory_proposals: [] }));
    });
    const hubA = await bootHub(t, dir2, fake2.driver, { automation: true });
    const ca = new Client(hubA.origin);
    await ca.login(hubA.token);
    const th2 = await newThread(ca);
    const id2 = await createRun(ca, th2, "再起動をまたぐ依頼");
    await waitRun(ca, th2, id2, (r) => r.status === "running" && r.tasks.some((x) => x.status === "running"));
    // プロセスが落ちた想定：A を止めずに、同じデータ領域で B を起動
    phase = "ok";
    const hubB = await bootHub(t, dir2, fake2.driver, { automation: true });
    // 後始末は登録の逆順：サーバー停止より先に、止めずに残したエンジン A の待ちを解く
    cleanup(t).hubs.push(() => {
      release();
      return Promise.resolve();
    });
    const cb = new Client(hubB.origin);
    await cb.login(hubB.token);
    let s2 = await cb.call<ThreadSnapshotResponse>("GET", `/threads/${th2}`);
    const r2 = runOf(s2, id2);
    assert.equal(r2.status, "waiting_user");
    assert.equal(r2.reason, "RESTARTED");
    assert.equal(r2.tasks[0].reason, "RESTARTED");
    await cb.call("POST", `/runs/${id2}/turns/T1/decision`, { version: r2.version, decision: "retry" });
    s2 = await waitRun(cb, th2, id2, (r) => r.status === "done");
    assert.equal(finalOf(s2, id2)?.text, "再開して完了 [W1]");
    // 再起動でオーケストレーター会話を失ったため、統合は新規会話＋自己完結プロンプトで続行
    const integ = runOf(s2, id2).turns.find((x) => x.kind === "integrate");
    assert.ok(integ?.notes.some((n) => n.code === "SESSION_RECOVERED"));
  });

  test("F5 相当：GET /session で CSRF 再取得、スナップショット＋Last-Event-ID で欠落なく追従", async (t) => {
    const dir = makeDataDir(t);
    const fake = fakeDriver(standardHandler());
    const hub = await bootHub(t, dir, fake.driver, { automation: true });
    const c = new Client(hub.origin);
    await c.login(hub.token);
    const csrf = c.csrf;
    // 一度きりトークンは再利用できない
    const again = await c.raw("POST", "/api/v1/session", { json: { token: hub.token } });
    assert.equal(again.status, 401);
    // 再読込：Cookie だけで CSRF を取り直す
    const reload = new Client(hub.origin);
    reload.cookie = c.cookie;
    reload.csrf = (await reload.call<{ csrf: string }>("GET", "/session")).csrf;
    assert.equal(reload.csrf, csrf);

    const threadId = await newThread(reload);
    const snap = await reload.call<ThreadSnapshotResponse>("GET", `/threads/${threadId}`);
    const id = await createRun(reload, threadId, "再読込のあとに進む依頼");
    const seen = await readEvents(reload, snap.cursor, (ev) => ev.some((e) => e.event === "run.snapshot" && e.data.runId === id && (e.data.run as RunView).status === "done"));
    assert.equal(seen[0].id, snap.cursor + 1, "スナップショットのカーソル直後から欠落なく届く");
    for (let i = 1; i < seen.length; i++) assert.equal(seen[i].id, seen[i - 1].id + 1);
    // 途中から（Last-Event-ID）でも同じ続きが届く
    const mid = seen[Math.floor(seen.length / 2)].id;
    const resumed = await readEvents(reload, mid, (ev) => ev.some((e) => e.id === seen[seen.length - 1].id));
    assert.equal(resumed[0].id, mid + 1);
    // CSRF なしの書き込みは拒否
    const noCsrf = new Client(hub.origin);
    noCsrf.cookie = c.cookie;
    assert.equal((await noCsrf.raw("POST", "/api/v1/threads", { json: {} })).status, 403);
  });

  test("旧 API は 404、Teams/Power Automate 系の語が応答・設定・イベント名に残っていない、静的配信の型", async (t) => {
    const dir = makeDataDir(t);
    const fake = fakeDriver(standardHandler());
    const hub = await bootHub(t, dir, fake.driver, { automation: true });
    const c = new Client(hub.origin);
    await c.login(hub.token);
    for (const path of ["/approvals/x", "/approvals", "/flows", "/queue"]) {
      assert.equal((await c.raw("GET", "/api/v1" + path)).status, 404, path);
    }
    assert.equal((await c.raw("POST", "/api/v1/approvals/x/decision", { json: {} })).status, 404);
    const banned = /teams|power ?automate|approval|flowLastSuccess|demoReady/i;
    const health = JSON.stringify(await c.call("GET", "/health"));
    const settings = JSON.stringify(await c.call("GET", "/settings"));
    assert.ok(!banned.test(health), health);
    assert.ok(!banned.test(settings), settings);
    for (const name of EVENT_NAMES) assert.ok(!banned.test(name), name);

    // 静的配信：Content-Type と CSP
    const index = await fetch(hub.origin + "/");
    assert.equal(index.status, 200);
    assert.match(index.headers.get("content-security-policy") ?? "", /default-src 'self'/);
    const theme = await fetch(hub.origin + "/theme.js");
    assert.equal(theme.status, 200);
    assert.match(theme.headers.get("content-type") ?? "", /javascript/);
    const icon = await fetch(hub.origin + "/favicon.svg");
    assert.equal(icon.status, 200);
    assert.match(icon.headers.get("content-type") ?? "", /image\/svg\+xml/);
    assert.equal(icon.headers.get("x-content-type-options"), "nosniff");
    const asset = await fetch(hub.origin + "/assets/app.js");
    assert.match(asset.headers.get("content-type") ?? "", /javascript/);
  });

  test("schema 1（v0.2.0 形）の旧データから起動して移行できる", async (t) => {
    const dir = makeDataDir(t);
    {
      const legacy = new Store(join(dir, "hub.sqlite"));
      legacy.put("thread", { id: "th-old", title: "旧スレッド", created: 1000 });
      legacy.put("message", { id: "r-old/user", threadId: "th-old", runId: "r-old", role: "user", label: "あなた", text: "以前の依頼", revision: 1 });
      legacy.put("message", { id: "r-old/single", threadId: "th-old", runId: "r-old", role: "assistant", label: "single", text: "以前の回答", revision: 1 });
      legacy.put("run", { id: "r-old", threadId: "th-old", clientRequestId: "q1", mode: "single", stage: "single", text: "以前の依頼", status: "done", version: 3, prompt: "x", outputs: {}, memory: [] });
      legacy.put("run", { id: "r-live", threadId: "th-old", clientRequestId: "q2", mode: "reviewed", stage: "review", text: "途中だった依頼", status: "running", version: 2, prompt: "y", outputs: {}, memory: [] });
      legacy.put("approval", { id: "ap-1", runId: "r-live", status: "pending" });
      legacy.put("settings", { id: "user", value: { automation: true, account: "", cdpPort: 9222 } });
      legacy.db.close();
    }
    const fake = fakeDriver(standardHandler());
    const hub = await bootHub(t, dir, fake.driver);
    const c = new Client(hub.origin);
    await c.login(hub.token);
    const snap = await c.call<ThreadSnapshotResponse>("GET", "/threads/th-old");
    assert.equal(snap.thread.title, "旧スレッド");
    assert.equal(runOf(snap, "r-old").status, "done");
    assert.equal(runOf(snap, "r-live").status, "cancelled");
    for (const r of snap.runs) assert.ok(runViewSchema.safeParse(r).success);
    const labels = snap.messages.map((m: Msg) => [m.id, m.label]);
    assert.deepEqual(labels, [["r-old/user", "user"], ["r-old/single", "final"]]);
    assert.equal(hub.db.all("approval").length, 0);
    const settings = await c.call<Settings>("GET", "/settings");
    assert.equal(settings.defaultConcurrency, 3);
    // 移行後も新しい依頼が通る
    const id = await createRun(c, "th-old", "移行後の依頼");
    const done = await waitRun(c, "th-old", id, (r) => r.status === "done");
    assert.ok(finalOf(done, id));
    assert.ok(existsSync(join(dir, "memory", "canonical", "RULES.md")));
    assert.ok(readFileSync(join(dir, "memory", "canonical", "RULES.md"), "utf8").startsWith("#"));
  });

  test("personal モード統合経路：account 空＋m365→copilot.cloud 転送＋opus→auto フォールバックで計画→ワーカー並列→統合まで完走", async (t) => {
    const dir = makeDataDir(t);
    const redirectedUrl =
      "https://copilot.cloud.microsoft/chat?es=SSR&redirfrom=mcmToCcm";
    let targets: Target[] = [
      {
        id: "ccm-orch",
        type: "page",
        url: redirectedUrl,
        webSocketDebuggerUrl: "ws://127.0.0.1:9222/devtools/page/ccm-orch",
      },
    ];
    let workerSeq = 1;
    const clock: Clock = {
      now: () => Date.now(),
      sleep: async () => Promise.resolve(),
    };

    const makePersonalPage = (targetId: string): PageTransport => {
      let editor = "";
      let users = 0;
      let lastPrompt = "";
      let menuOpen = false;
      let current = "自動";
      const items = [
        {
          label: "自動 考える時間の長さを決定します",
          subText: "",
          testId: "gptSubMenuModelTrigger-Magic",
          trigger: false,
          checked: true,
          disabled: false,
        },
        {
          label: "クイック応答 すぐに回答します",
          subText: "",
          testId: "gptSubMenuModelTrigger-Chat",
          trigger: false,
          checked: false,
          disabled: false,
        },
        {
          label: "Think Deeper より良い回答のために長く考えます",
          subText: "",
          testId: "gptSubMenuModelTrigger-Reasoning",
          trigger: false,
          checked: false,
          disabled: false,
        },
      ];

      const buildHtml = (): string => {
        const rid = runIdOf(lastPrompt);
        if (targetId === "ccm-orch" && users === 1) {
          return withJson("個人面で 2 タスクに分割して進めます。", {
            hub: 1,
            run: rid,
            mode: "delegate",
            concurrency: 2,
            tasks: [
              {
                id: "T1",
                title: "個人面調査 A",
                model: "opus",
                prompt: "A を調べる",
                attachments: [],
                dependsOn: [],
              },
              {
                id: "T2",
                title: "個人面調査 B",
                model: "gpt",
                prompt: "B を調べる",
                attachments: [],
                dependsOn: [],
              },
            ],
          });
        }
        if (targetId === "ccm-orch") {
          return withJson("個人面で統合を完了しました [W1][W2]。", {
            hub: 1,
            run: rid,
            action: "final",
            memory_proposals: [],
          });
        }
        return `<p>${targetId} の個人面結果</p>`;
      };

      return {
        targetId,
        async call<T>(fn: (...args: never[]) => T | Promise<T>, ...args: unknown[]): Promise<T> {
          if (fn === (domReadWorkArea as unknown)) {
            return { left: 0, top: 0, width: 1600, height: 900 } as T;
          }
          if (fn === (domVerifyOrigin as unknown)) {
            return { ok: true, origin: "https://copilot.cloud.microsoft" } as T;
          }
          if (fn === (domReadScreenState as unknown)) {
            return {
              ready: true,
              originMatches: true,
              inputVisible: true,
              sendExists: true,
              attachExists: true,
              attachButtonExists: true,
              modelSwitcherExists: true,
              surface: "chat",
              homeComposer: false,
              selector: "#m365-chat-editor-target-element",
              signinRequired: false,
              accountStatus: "skip",
              workModeOk: true,
              workModeAmbiguous: false,
              url: redirectedUrl,
              title: "チャット | Microsoft Copilot",
              readyState: "complete",
            } as T;
          }
          if (fn === (domReadFreshProbe as unknown)) {
            return {
              url: redirectedUrl,
              path: "/chat",
              home: true,
              users,
              editorLen: editor.length,
              chips: 0,
              tempChat: false,
              tempLabel: "",
              tempToggles: 1,
            } as T;
          }
          if (fn === (domClickNewChat as unknown)) {
            users = 0;
            editor = "";
            return { clicked: true, label: "新しいチャット", score: 1000, rejected: [] } as T;
          }
          if (fn === (domModelMenuStep as unknown)) {
            const step = args[0] as ModelMenuStepArgs;
            if (step.op === "open") menuOpen = true;
            else if (step.op === "escape" || step.op === "toggleClose") menuOpen = false;
            else if (step.op === "pick" || step.op === "enter") {
              current = "自動";
              menuOpen = false;
            }
            return {
              present: true,
              open: menuOpen,
              animating: false,
              current,
              items: menuOpen ? items : [],
            } as T;
          }
          if (fn === (domFocusChatInput as unknown)) return { ok: true, sel: "#editor" } as T;
          if (fn === (domSetEditorCaret as unknown)) return { ok: true, moved: false } as T;
          if (fn === (domSetEditorCaretEnd as unknown)) return { ok: true } as T;
          if (fn === (domReadChatInput as unknown)) return { found: true, text: editor } as T;
          if (fn === (domClickSend as unknown)) {
            lastPrompt = editor;
            editor = "";
            users++;
            return { clicked: true, label: "送信", candidates: [] } as T;
          }
          if (fn === (domReadReplyInfo as unknown)) {
            const html = buildHtml();
            return {
              panels: 0,
              progress: 0,
              progressLabel: "",
              activityLen: 0,
              activity: "0/0",
              text: html.replace(/<[^>]+>/g, ""),
              answerHtml: html,
              copyReady: true,
              count: users,
              codes: [],
              limit: null,
              busy: null,
              limitIn: null,
              busyIn: null,
              url: "https://copilot.cloud.microsoft/chat/conversation/4c510778-c225-48e6-8acd-4c76412b6ca9",
              conversation: "4c510778-c225-48e6-8acd-4c76412b6ca9",
              banner: null,
              bannerText: "",
              error: null,
              errorText: "",
              users,
              generating: false,
              stopVisible: false,
              streamingVisible: false,
            } as T;
          }
          throw new Error(`Unhandled page.call: ${fn.name}`);
        },
        async callObject() {
          return undefined;
        },
        async command<T = Record<string, unknown>>(
          method: string,
          params: Record<string, unknown> = {},
        ): Promise<T> {
          if (method === "Input.insertText" && typeof params.text === "string") {
            editor += params.text;
          }
          if (method === "Input.dispatchKeyEvent" && params.key === "Backspace") {
            editor = "";
          }
          return {} as T;
        },
        onEvent() {
          return () => {};
        },
        close() {},
      };
    };

    const transport: BrowserTransport = {
      async listTargets() {
        return targets;
      },
      async connectTarget(_s, target) {
        return makePersonalPage(target.id ?? "ccm-orch");
      },
      async createTarget(_s, params) {
        const id = `ccm-w-${workerSeq++}`;
        targets = [
          ...targets,
          {
            id,
            type: "page",
            url: params.url.replace("m365.cloud.microsoft", "copilot.cloud.microsoft"),
            webSocketDebuggerUrl: `ws://127.0.0.1:9222/devtools/page/${id}`,
          },
        ];
        return id;
      },
      async getWindowForTarget() {
        return 1;
      },
      async setWindowBounds() {},
      async closeTarget(_s, id) {
        targets = targets.filter((x) => x.id !== id);
        return true;
      },
    };

    // 実 createCopilotDriver を組み込んで personal モードを通し検証
    const dbBox: { current?: Store } = {};
    const readLiveSettings = (): Settings =>
      settingsSchema.parse(
        dbBox.current?.get<{ value: unknown }>("settings", "user")?.value ?? {},
      );
    const realDriver = createCopilotDriver({
      settings: readLiveSettings,
      configDir: resolve("config"),
      transport,
      clock,
      selectors: { ...defaultSelectorsConfig(), minSendIntervalMs: 0, pollIntervalMs: 200 },
      modelsConfig: defaultModelsConfig(),
    });

    const hub = await bootHub(t, dir, realDriver, { automation: false, account: "" });
    dbBox.current = hub.db;

    const c = new Client(hub.origin);
    await c.login(hub.token);
    const cursorBeforePatch = hub.db.cursor();

    // PATCH /settings で personal + automation=true + account="" へ切替
    const patched = await c.call<Settings>("PATCH", "/settings", {
      accountKind: "personal",
      automation: true,
      account: "",
      copilotUrl: "https://m365.cloud.microsoft/chat",
    });
    assert.equal(patched.accountKind, "personal");
    assert.equal(patched.automation, true);
    assert.ok(hub.db.since(cursorBeforePatch).some((e) => e.kind === "settings.changed"));
    let readyCdp = false;
    for (let i = 0; i < 40 && !readyCdp; i++) {
      readyCdp = hub.db
        .since(cursorBeforePatch)
        .some((e) => e.kind === "cdp.status" && JSON.parse(e.body).state === "ready");
      if (!readyCdp) await new Promise((r) => setTimeout(r, 10));
    }
    assert.ok(readyCdp, "cdp.status(ready) should arrive asynchronously after PATCH /settings");

    // personal + account 空で /cdp/connect と /health が ready になる
    const conn = await c.call<{ state: string }>("POST", "/cdp/connect");
    assert.equal(conn.state, "ready");
    const health = await c.call<HealthAuthenticated>("GET", "/health");
    assert.equal(health.automation, true);
    assert.equal(health.cdp.state, "ready");

    // 計画 → ワーカー並列（opus/gpt → auto フォールバック）→ 統合まで完走
    const threadId = await newThread(c);
    const runId = await createRun(c, threadId, "個人モードで並列実行するテスト依頼");
    const snap = await waitRun(c, threadId, runId, (r) => r.status === "done");
    const rv = runOf(snap, runId);
    assert.equal(rv.mode, "delegate");
    assert.equal(rv.tasks.length, 2);
    assert.ok(rv.tasks.every((task) => task.status === "done"));
    assert.ok(rv.tasks.every((task) => task.windowOpened === true));
    assert.ok(rv.tasks.every((task) => task.modelUsed === "auto"));
    assert.ok(
      rv.tasks.every((task) => task.notes.some((n) => n.code === "MODEL_UNAVAILABLE")),
    );
    assert.equal(finalOf(snap, runId)?.text, "個人面で統合を完了しました [W1][W2]。");
  });

  test("個人面の採取 HTML（scriptor-component-code-block）：計画段で修復も縮退も起きずに 3 タスク分担（T1・T2→T3）と統合まで完走", async (t) => {
    const dir = makeDataDir(t);
    const capturedPlanHtml = readFileSync(
      resolve("tests/fixtures/personal-orchestrator-reply-1.html"),
      "utf8",
    );
    const capturedWorkerHtml = readFileSync(
      resolve("tests/fixtures/personal-worker-reply.html"),
      "utf8",
    );
    const capturedRunId = "2a386408-7bee-44bd-bad8-94aee2542784";
    assert.ok(capturedPlanHtml.includes(capturedRunId));

    const fake = fakeDriver(async (ctx, req) => {
      const rid = runIdOf(req.prompt);
      if (ctx.kind === "orchestrator" && req.expectedTurnIndex === 1) {
        return result(capturedPlanHtml.replace(capturedRunId, rid));
      }
      if (ctx.kind === "worker") {
        const w = workerOf(req.prompt);
        if (w === "W1") return result(capturedWorkerHtml, req.model);
        return result(`<p>${w} の分担結果です。</p>`, req.model);
      }
      // 統合段も個人面と同じ .scriptor-component-code-block 形式で返す
      const finalJson = JSON.stringify({
        hub: 1,
        run: rid,
        action: "final",
        memory_proposals: [],
      });
      const integrateHtml = capturedPlanHtml
        .replace(
          /<p>[\s\S]*?<\/p>/,
          "<p>決定事項と未決事項・次の一手を統合しました [W1][W2][W3]。</p>",
        )
        .replace(
          /(<div data-line-index="0"[^>]*>)[\s\S]*?(<\/div>)/,
          `$1${finalJson}$2`,
        );
      return result(integrateHtml);
    });

    const hub = await bootHub(t, dir, fake.driver, {
      automation: true,
      accountKind: "personal",
      account: "",
    });
    const c = new Client(hub.origin);
    await c.login(hub.token);
    const threadId = await newThread(c);

    // 採取フィクスチャの計画 JSON が参照する fictional-memo.txt を添付する
    const up = await c.raw("POST", `/api/v1/threads/${threadId}/attachments`, {
      body: new TextEncoder().encode("FULLRUN-V101 架空メモ"),
      headers: {
        "Content-Type": "application/octet-stream",
        "X-File-Name": encodeURIComponent("fictional-memo.txt"),
      },
    });
    assert.equal(up.status, 201);
    const att = (await up.json()) as { id: string };

    const runId = await createRun(c, threadId, "添付メモを分担してまとめて", {
      attachmentIds: [att.id],
      concurrency: 2,
    });
    const snap = await waitRun(c, threadId, runId, (r) => r.status === "done");
    const rv = runOf(snap, runId);

    // 修復依頼も単一ワーカー縮退も起きず、T1・T2・T3（T3 は T1・T2 に依存）の delegate で完了する
    assert.equal(rv.mode, "delegate");
    assert.equal(rv.planRepaired, false);
    assert.equal(rv.degraded, null);
    assert.equal(
      rv.notes.some(
        (n) => n.code === "PLAN_REPAIRED" || n.code === "DEGRADED_SINGLE_WORKER",
      ),
      false,
    );
    assert.deepEqual(
      rv.tasks.map((task) => [task.id, task.status, task.dependsOn]),
      [
        ["T1", "done", []],
        ["T2", "done", []],
        ["T3", "done", ["T1", "T2"]],
      ],
    );
    // オーケストレーター呼び出しは計画 1 回＋統合 1 回の計 2 回のみ（修復依頼なし）
    assert.equal(
      fake.requests.filter((r) => r.kind === "orchestrator").length,
      2,
    );

    const planMsg = snap.messages.find((m) => m.runId === runId && m.label === "plan");
    assert.ok(planMsg);
    assert.equal(planMsg.text.includes("JSON"), false);
    assert.equal(planMsg.text.includes("コードをコピー"), false);

    const w1Msg = snap.messages.find((m) => m.runId === runId && m.label === "T1");
    assert.ok(w1Msg);
    assert.ok(w1Msg.text.includes("# FULLRUN-V101 まとめ"));
    assert.ok(w1Msg.text.includes("**英語版を作る時期**"));
    assert.equal((w1Msg.text.match(/example\.invalid/g) ?? []).length, 1);

    assert.equal(
      finalOf(snap, runId)?.text,
      "決定事項と未決事項・次の一手を統合しました [W1][W2][W3]。",
    );
  });
});
