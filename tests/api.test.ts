import { describe, test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { join, resolve } from "node:path";
import { tmpdir } from "node:os";
import { settingsSchema, type Settings } from "@hub/contracts";
import { Store } from "../apps/server/src/db/store";
import { Engine } from "../apps/server/src/engine/engine";
import { application, formatLaunchUrlLine } from "../apps/server/src/api/app";
import type { CopilotDriver, DriverStatus, MemoryPort } from "../apps/server/src/ports";

function setupApi(
  t: { after: (fn: () => void | Promise<void>) => void },
  opts?: {
    automation?: boolean;
    account?: string;
    site?: string;
    cdpState?: "ready" | "offline";
    driverStatus?: () => Promise<DriverStatus>;
  },
) {
  const dir = mkdtempSync(join(tmpdir(), "hub-api-"));
  const db = new Store(":memory:");
  db.put("meta", { id: "device", name: "dev-test" });

  let currentSettings: Settings = settingsSchema.parse({
    automation: opts?.automation ?? false,
    account: opts?.account ?? "",
    site: opts?.site ?? "",
    defaultConcurrency: 3,
  });
  let connectCdpCalls = 0;

  const driver: CopilotDriver = {
    status:
      opts?.driverStatus ??
      (async () => ({
        state: opts?.cdpState ?? "ready",
        target: "127.0.0.1:9222",
        openWorkers: 0,
      })),
    open: async (kind) => ({
      kind,
      turn: async () => ({
        html: "<p>ok</p>",
        conversation: "c",
        modelUsed: "auto",
      }),
      close: async () => {},
    }),
    exhausted: () => [],
    closeAllWorkers: async () => 0,
  };

  const memory: MemoryPort = {
    inject: () => ({ text: "", refs: [] }),
    registerProposals: () => [],
  };

  const engine = new Engine({
    db,
    driver,
    memory,
    configDir: resolve("config"),
    stagingDir: join(dir, "staging"),
    settings: () => currentSettings,
    minSendIntervalMs: 0,
  });

  const origin = "http://127.0.0.1:43210";
  const host = new URL(origin).host;
  const app = application({
    engine,
    db,
    webDir: resolve("apps/web"),
    dataDir: dir,
    origin,
    launchToken: "launch-secret",
    setSettings: (next) => {
      currentSettings = next;
      db.put("settings", { id: "user", value: next });
      return next;
    },
    connectCdp: async () => {
      connectCdpCalls++;
      return {
        state: "ready",
        target: "127.0.0.1:9222",
        detail: "connected",
      };
    },
  });

  t.after(async () => {
    await engine.stop();
    db.db.close();
    rmSync(dir, { recursive: true, force: true });
  });

  const rawRequest = (
    path: string,
    init: {
      method?: string;
      headers?: Record<string, string>;
      body?: BodyInit | null;
    } = {},
  ) =>
    app.request(origin + "/api/v1" + path, {
      method: init.method ?? "GET",
      headers: {
        Host: host,
        Origin: origin,
        ...init.headers,
      },
      body: init.body,
    });

  const login = async () => {
    const res = await rawRequest("/session", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ token: "launch-secret" }),
    });
    assert.equal(res.status, 200);
    const cookie = res.headers.get("set-cookie") ?? "";
    const json = (await res.json()) as { csrf: string };
    return {
      cookie,
      authHeaders: {
        Cookie: cookie.split(";")[0],
        "X-CSRF-Token": json.csrf,
      },
    };
  };

  return {
    dir,
    db,
    engine,
    app,
    origin,
    host,
    rawRequest,
    login,
    getConnectCdpCalls: () => connectCdpCalls,
  };
}

describe("HTTP API security, runs, attachments, SSE, settings", () => {
  test("enforces Host/Origin/CSP, single-use launch token, session sliding expiry, CSRF, and 404 on legacy /approvals", async (t) => {
    let now = Date.now();
    t.mock.method(Date, "now", () => now);
    const { rawRequest, login } = setupApi(t);

    // Unauthenticated health returns minimal {ok:true} + security headers
    const h0 = await rawRequest("/health");
    assert.equal(h0.status, 200);
    assert.deepEqual(await h0.json(), { ok: true });
    assert.match(h0.headers.get("content-security-policy") ?? "", /default-src 'self'/);

    // Host mismatch / Origin mismatch -> 403 ORIGIN_DENIED
    assert.equal(
      (await rawRequest("/health", { headers: { Host: "localhost:43210" } })).status,
      403,
    );
    assert.equal(
      (
        await rawRequest("/session", {
          method: "POST",
          headers: { Origin: "null", "Content-Type": "application/json" },
          body: JSON.stringify({ token: "launch-secret" }),
        })
      ).status,
      403,
    );

    // Unauthenticated protected endpoints -> 401
    assert.equal((await rawRequest("/threads")).status, 401);
    assert.equal((await rawRequest("/events")).status, 401);

    // Exchange launch token once
    const { cookie, authHeaders } = await login();
    assert.match(cookie, /HttpOnly/);
    assert.match(cookie, /SameSite=Strict/i);

    // Reusing launch token -> 401
    const reuse = await rawRequest("/session", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ token: "launch-secret" }),
    });
    assert.equal(reuse.status, 401);

    // Missing CSRF on write -> 403
    const noCsrf = await rawRequest("/threads", {
      method: "POST",
      headers: {
        Cookie: authHeaders.Cookie,
        "Content-Type": "application/json",
      },
      body: JSON.stringify({}),
    });
    assert.equal(noCsrf.status, 403);

    // Authenticated health matches v1 schema (no demoReady / flowLastSuccess)
    const h1 = (await (
      await rawRequest("/health", { headers: authHeaders })
    ).json()) as Record<string, unknown>;
    assert.equal(h1.ok, true);
    assert.equal(h1.version, "1.0.1");
    assert.equal(h1.device, "dev-test");
    assert.equal("demoReady" in h1, false);
    assert.equal("flowLastSuccess" in h1, false);

    // POST /cdp/connect returns 409 SETUP_REQUIRED until account + (automation or site) are configured
    const cdpUnset = await rawRequest("/cdp/connect", {
      method: "POST",
      headers: authHeaders,
    });
    assert.equal(cdpUnset.status, 409);
    assert.equal(
      ((await cdpUnset.json()) as { code: string }).code,
      "SETUP_REQUIRED",
    );

    const patchForCdp = await rawRequest("/settings", {
      method: "PATCH",
      headers: { ...authHeaders, "Content-Type": "application/json" },
      body: JSON.stringify({ automation: true, account: "demo-account" }),
    });
    assert.equal(patchForCdp.status, 200);

    // POST /cdp/connect returns 202 and records cdp.status event
    const cdpRes = await rawRequest("/cdp/connect", {
      method: "POST",
      headers: authHeaders,
    });
    assert.equal(cdpRes.status, 202);
    const cdpJson = (await cdpRes.json()) as { state: string; target: string };
    assert.equal(cdpJson.state, "ready");
    assert.equal(cdpJson.target, "127.0.0.1:9222");

    // Legacy /approvals route returns 404
    const legacy = await rawRequest("/approvals/a/decision", {
      method: "POST",
      headers: { ...authHeaders, "Content-Type": "application/json" },
      body: JSON.stringify({}),
    });
    assert.equal(legacy.status, 404);

    // Sliding session extends up to 24h absolute max
    for (let i = 0; i < 7; i++) {
      now += 3 * 3600000;
      assert.equal(
        (await rawRequest("/session", { headers: authHeaders })).status,
        200,
      );
    }
    now += 3 * 3600000;
    assert.equal(
      (await rawRequest("/session", { headers: authHeaders })).status,
      401,
    );
  });

  test("run creation idempotency, KEY_REUSED, RUN_QUEUE_FULL, TEXT_REQUIRED, version 409, and THREAD_BUSY", async (t) => {
    const { rawRequest, login, engine } = setupApi(t, { automation: false });
    const { authHeaders } = await login();
    const jsonHeaders = { ...authHeaders, "Content-Type": "application/json" };

    const thRes = await rawRequest("/threads", {
      method: "POST",
      headers: jsonHeaders,
      body: JSON.stringify({ title: "検証スレッド" }),
    });
    assert.equal(thRes.status, 201);
    const thread = (await thRes.json()) as { id: string };

    // Blank text -> 422 TEXT_REQUIRED
    const emptyRes = await rawRequest(`/threads/${thread.id}/runs`, {
      method: "POST",
      headers: jsonHeaders,
      body: JSON.stringify({ clientRequestId: "k0", text: "   " }),
    });
    assert.equal(emptyRes.status, 422);
    assert.equal(
      ((await emptyRes.json()) as { code: string }).code,
      "TEXT_REQUIRED",
    );

    // Create run 1
    const r1Res = await rawRequest(`/threads/${thread.id}/runs`, {
      method: "POST",
      headers: jsonHeaders,
      body: JSON.stringify({ clientRequestId: "k1", text: "1件目" }),
    });
    assert.equal(r1Res.status, 202);
    const r1 = (await r1Res.json()) as { runId: string; status: string };

    // Same key + same content -> idempotent same runId
    const r1Dup = await rawRequest(`/threads/${thread.id}/runs`, {
      method: "POST",
      headers: jsonHeaders,
      body: JSON.stringify({ clientRequestId: "k1", text: "1件目" }),
    });
    assert.equal(r1Dup.status, 202);
    assert.equal(((await r1Dup.json()) as { runId: string }).runId, r1.runId);

    // Same key + different content -> 409 KEY_REUSED
    const r1Conflict = await rawRequest(`/threads/${thread.id}/runs`, {
      method: "POST",
      headers: jsonHeaders,
      body: JSON.stringify({ clientRequestId: "k1", text: "別内容" }),
    });
    assert.equal(r1Conflict.status, 409);
    assert.equal(
      ((await r1Conflict.json()) as { code: string }).code,
      "KEY_REUSED",
    );

    // Create run 2 (queued reserve = 2nd active run in thread -> OK)
    const r2Res = await rawRequest(`/threads/${thread.id}/runs`, {
      method: "POST",
      headers: jsonHeaders,
      body: JSON.stringify({ clientRequestId: "k2", text: "2件目" }),
    });
    assert.equal(r2Res.status, 202);
    const r2 = (await r2Res.json()) as { runId: string };

    // Create run 3 in same thread -> 409 RUN_QUEUE_FULL
    const r3Res = await rawRequest(`/threads/${thread.id}/runs`, {
      method: "POST",
      headers: jsonHeaders,
      body: JSON.stringify({ clientRequestId: "k3", text: "3件目" }),
    });
    assert.equal(r3Res.status, 409);
    assert.equal(
      ((await r3Res.json()) as { code: string }).code,
      "RUN_QUEUE_FULL",
    );

    await engine.waitForIdle();

    // Thread deletion while active -> 409 THREAD_BUSY
    const delBusy = await rawRequest(`/threads/${thread.id}`, {
      method: "DELETE",
      headers: authHeaders,
    });
    assert.equal(delBusy.status, 409);
    assert.equal(
      ((await delBusy.json()) as { code: string }).code,
      "THREAD_BUSY",
    );

    // Snapshot hides full prompt
    const snap = (await (
      await rawRequest(`/threads/${thread.id}`, { headers: authHeaders })
    ).json()) as { runs: Record<string, unknown>[] };
    assert.equal("prompt" in snap.runs[0], false);
    assert.equal("turnsInternal" in snap.runs[0], false);

    // Version mismatch -> 409 RUN_CHANGED
    const badVer = await rawRequest(`/runs/${r1.runId}/cancel`, {
      method: "POST",
      headers: jsonHeaders,
      body: JSON.stringify({ version: 999 }),
    });
    assert.equal(badVer.status, 409);
    assert.equal(
      ((await badVer.json()) as { code: string }).code,
      "RUN_CHANGED",
    );

    // Cancel both runs and delete thread
    const v1 = Number(snap.runs.find((x) => x.id === r1.runId)!.version);
    const v2 = Number(snap.runs.find((x) => x.id === r2.runId)!.version);
    assert.equal(
      (
        await rawRequest(`/runs/${r1.runId}/cancel`, {
          method: "POST",
          headers: jsonHeaders,
          body: JSON.stringify({ version: v1 }),
        })
      ).status,
      202,
    );
    assert.equal(
      (
        await rawRequest(`/runs/${r2.runId}/cancel`, {
          method: "POST",
          headers: jsonHeaders,
          body: JSON.stringify({ version: v2 }),
        })
      ).status,
      202,
    );
    assert.equal(
      (
        await rawRequest(`/threads/${thread.id}`, {
          method: "DELETE",
          headers: authHeaders,
        })
      ).status,
      200,
    );
  });

  test("attachment upload sanitizes traversal names, supports >1MiB files, rejects bad files, and supports SSE Last-Event-ID resume", async (t) => {
    const { rawRequest, login, db } = setupApi(t);
    const { authHeaders } = await login();
    const jsonHeaders = { ...authHeaders, "Content-Type": "application/json" };

    const thread = (await (
      await rawRequest("/threads", {
        method: "POST",
        headers: jsonHeaders,
        body: JSON.stringify({ title: "添付API" }),
      })
    ).json()) as { id: string };

    // Path traversal filename is sanitized to basename
    const up1 = await rawRequest(`/threads/${thread.id}/attachments`, {
      method: "POST",
      headers: {
        ...authHeaders,
        "Content-Type": "application/octet-stream",
        "X-File-Name": encodeURIComponent("../../secret/議事録.pdf"),
      },
      body: new TextEncoder().encode("dummy pdf content"),
    });
    assert.equal(up1.status, 201);
    const att1 = (await up1.json()) as {
      id: string;
      name: string;
      size: number;
      sha256: string;
    };
    assert.equal(att1.name, "議事録.pdf");
    assert.equal(att1.sha256.length, 64);

    // > 1 MiB file succeeds (bypasses general 1 MiB body limit)
    const bigBuf = new Uint8Array(1_200_000).fill(65);
    const upBig = await rawRequest(`/threads/${thread.id}/attachments`, {
      method: "POST",
      headers: {
        ...authHeaders,
        "Content-Type": "application/octet-stream",
        "X-File-Name": encodeURIComponent("large.txt"),
      },
      body: bigBuf,
    });
    assert.equal(upBig.status, 201);
    const attBig = (await upBig.json()) as { id: string; size: number };
    assert.equal(attBig.size, 1_200_000);

    // Unsupported extension -> 422 UNSUPPORTED_EXTENSION
    const upBadExt = await rawRequest(`/threads/${thread.id}/attachments`, {
      method: "POST",
      headers: {
        ...authHeaders,
        "Content-Type": "application/octet-stream",
        "X-File-Name": encodeURIComponent("script.exe"),
      },
      body: new TextEncoder().encode("mz"),
    });
    assert.equal(upBadExt.status, 422);
    assert.equal(
      ((await upBadExt.json()) as { code: string }).code,
      "UNSUPPORTED_EXTENSION",
    );

    // 0-byte -> 422 EMPTY_FILE
    const upEmpty = await rawRequest(`/threads/${thread.id}/attachments`, {
      method: "POST",
      headers: {
        ...authHeaders,
        "Content-Type": "application/octet-stream",
        "X-File-Name": encodeURIComponent("empty.txt"),
      },
      body: new Uint8Array(0),
    });
    assert.equal(upEmpty.status, 422);
    assert.equal(
      ((await upEmpty.json()) as { code: string }).code,
      "EMPTY_FILE",
    );

    // Duplicate filename -> 422 DUPLICATE_FILENAME
    const upDup = await rawRequest(`/threads/${thread.id}/attachments`, {
      method: "POST",
      headers: {
        ...authHeaders,
        "Content-Type": "application/octet-stream",
        "X-File-Name": encodeURIComponent("議事録.pdf"),
      },
      body: new TextEncoder().encode("again"),
    });
    assert.equal(upDup.status, 422);
    assert.equal(
      ((await upDup.json()) as { code: string }).code,
      "DUPLICATE_FILENAME",
    );

    // Draft deletion works
    assert.equal(
      (
        await rawRequest(`/attachments/${attBig.id}`, {
          method: "DELETE",
          headers: authHeaders,
        })
      ).status,
      200,
    );

    // SSE Last-Event-ID takes precedence over ?after=0
    const cursorBefore = db.cursor();
    db.event("cdp.status", { state: "ready" });
    const sse = await rawRequest("/events?after=0", {
      headers: {
        ...authHeaders,
        "Last-Event-ID": String(cursorBefore),
      },
    });
    assert.equal(sse.status, 200);
    assert.match(sse.headers.get("content-type") ?? "", /text\/event-stream/);
    const reader = sse.body!.getReader();
    const firstChunk = new TextDecoder().decode((await reader.read()).value);
    assert.match(firstChunk, /event: cdp\.status/);
    assert.equal(firstChunk.includes("attachment.updated"), false);
    await reader.cancel();

    // Out-of-range cursor -> 204
    const oob = await rawRequest(`/events?after=${db.cursor() + 100}`, {
      headers: authHeaders,
    });
    assert.equal(oob.status, 204);

    // Invalid cursor -> 422 INVALID_CURSOR
    const badCursor = await rawRequest("/events?after=abc", {
      headers: authHeaders,
    });
    assert.equal(badCursor.status, 422);

    // Settings PATCH trims baseFolder and rejects unknown keys
    const patchOk = await rawRequest("/settings", {
      method: "PATCH",
      headers: jsonHeaders,
      body: JSON.stringify({ baseFolder: "/Team/Sub/", defaultConcurrency: 4 }),
    });
    assert.equal(patchOk.status, 200);
    const updatedSettings = (await patchOk.json()) as Settings;
    assert.equal(updatedSettings.baseFolder, "Team/Sub");
    assert.equal(updatedSettings.defaultConcurrency, 4);

    const patchUnknown = await rawRequest("/settings", {
      method: "PATCH",
      headers: jsonHeaders,
      body: JSON.stringify({ unknownOption: 1 }),
    });
    assert.equal(patchUnknown.status, 422);
  });

  test("POST /cdp/connect allows SharePoint site even when automation is OFF, and rejects missing account or both automation/site with 409 SETUP_REQUIRED", async (t) => {
    const { rawRequest, login, getConnectCdpCalls } = setupApi(t);
    const { authHeaders } = await login();
    const jsonHeaders = { ...authHeaders, "Content-Type": "application/json" };

    const patchSettings = async (patch: Record<string, unknown>) => {
      const res = await rawRequest("/settings", {
        method: "PATCH",
        headers: jsonHeaders,
        body: JSON.stringify(patch),
      });
      assert.equal(res.status, 200);
    };

    // 1) automation=false, site="", account="demo-account" -> 409 SETUP_REQUIRED
    await patchSettings({ automation: false, site: "", account: "demo-account" });
    let res = await rawRequest("/cdp/connect", { method: "POST", headers: authHeaders });
    assert.equal(res.status, 409);
    assert.equal(((await res.json()) as { code: string }).code, "SETUP_REQUIRED");
    assert.equal(getConnectCdpCalls(), 0);

    // 2) automation=true, site="", account="" -> 409 SETUP_REQUIRED
    await patchSettings({ automation: true, site: "", account: "" });
    res = await rawRequest("/cdp/connect", { method: "POST", headers: authHeaders });
    assert.equal(res.status, 409);
    assert.equal(((await res.json()) as { code: string }).code, "SETUP_REQUIRED");
    assert.equal(getConnectCdpCalls(), 0);

    // 3) automation=false, site set, account="" -> 409 SETUP_REQUIRED
    await patchSettings({
      automation: false,
      site: "https://example.invalid/sites/team",
      account: "",
    });
    res = await rawRequest("/cdp/connect", { method: "POST", headers: authHeaders });
    assert.equal(res.status, 409);
    assert.equal(((await res.json()) as { code: string }).code, "SETUP_REQUIRED");
    assert.equal(getConnectCdpCalls(), 0);

    // 4) automation=false, site set, account set -> 202 (SharePoint-only Edge launch)
    await patchSettings({
      automation: false,
      site: "https://example.invalid/sites/team",
      account: "demo-account",
    });
    res = await rawRequest("/cdp/connect", { method: "POST", headers: authHeaders });
    assert.equal(res.status, 202);
    assert.equal(getConnectCdpCalls(), 1);

    // 5) automation=true, site="", account set -> 202
    await patchSettings({
      automation: true,
      site: "",
      account: "demo-account",
    });
    res = await rawRequest("/cdp/connect", { method: "POST", headers: authHeaders });
    assert.equal(res.status, 202);
    assert.equal(getConnectCdpCalls(), 2);
  });

  test("PATCH /settings with accountKind emits settings.changed & cdp.status, updates /health immediately, and allows personal empty-account /cdp/connect", async (t) => {
    const { db, rawRequest, login, getConnectCdpCalls } = setupApi(t);
    const { authHeaders } = await login();
    const jsonHeaders = { ...authHeaders, "Content-Type": "application/json" };

    const beforeCursor = db.cursor();
    const patchRes = await rawRequest("/settings", {
      method: "PATCH",
      headers: jsonHeaders,
      body: JSON.stringify({
        accountKind: "personal",
        automation: true,
        account: "",
      }),
    });
    assert.equal(patchRes.status, 200);
    const saved = (await patchRes.json()) as Settings;
    assert.equal(saved.accountKind, "personal");
    assert.equal(saved.automation, true);
    assert.equal(saved.account, "");

    // SSE イベントに settings.changed({v:1}) が即時記録され、非同期再評価後に cdp.status も届くこと
    const immediate = db.since(beforeCursor);
    const changed = immediate.find((e) => e.kind === "settings.changed");
    assert.ok(changed, "settings.changed event must be emitted synchronously");
    assert.deepEqual(JSON.parse(changed.body), { v: 1 });

    let hasCdpStatus = immediate.some((e) => e.kind === "cdp.status");
    for (let i = 0; i < 40 && !hasCdpStatus; i++) {
      await new Promise((r) => setTimeout(r, 10));
      hasCdpStatus = db.since(beforeCursor).some((e) => e.kind === "cdp.status");
    }
    assert.ok(
      hasCdpStatus,
      "cdp.status should be re-evaluated asynchronously after PATCH /settings",
    );

    // PATCH 直後の /health が新設定（automation=true）を即座に返す
    const healthRes = await rawRequest("/health", { headers: authHeaders });
    assert.equal(healthRes.status, 200);
    const health = (await healthRes.json()) as { automation: boolean; version: string };
    assert.equal(health.automation, true);
    assert.equal(health.version, "1.0.1");

    // personal + automation=true + account="" で POST /cdp/connect が 202 になる
    const connectOk = await rawRequest("/cdp/connect", {
      method: "POST",
      headers: authHeaders,
    });
    assert.equal(connectOk.status, 202);
    assert.equal(getConnectCdpCalls(), 1);

    // SharePoint のみ（automation=false, site 非空, account=""）は personal でも 409 SETUP_REQUIRED を維持
    const spOnlyPatch = await rawRequest("/settings", {
      method: "PATCH",
      headers: jsonHeaders,
      body: JSON.stringify({
        accountKind: "personal",
        automation: false,
        site: "https://example.invalid/sites/team",
        account: "",
      }),
    });
    assert.equal(spOnlyPatch.status, 200);
    const connectDenied = await rawRequest("/cdp/connect", {
      method: "POST",
      headers: authHeaders,
    });
    assert.equal(connectDenied.status, 409);
    assert.equal(
      ((await connectDenied.json()) as { code: string }).code,
      "SETUP_REQUIRED",
    );
  });

  test("PATCH /settings returns immediately without waiting for slow driver.status() and emits cdp.status asynchronously (failures swallowed safely)", async (t) => {
    let resolveStatus!: (s: DriverStatus) => void;
    let statusCalls = 0;
    const { db, rawRequest, login } = setupApi(t, {
      driverStatus: () => {
        statusCalls++;
        if (statusCalls === 1) {
          return new Promise<DriverStatus>((resolve) => {
            resolveStatus = resolve;
          });
        }
        return Promise.reject(new Error("CDP_UNREACHABLE"));
      },
    });
    const { authHeaders } = await login();
    const jsonHeaders = { ...authHeaders, "Content-Type": "application/json" };

    // 1) driver.status() が未解決のままでも PATCH /settings は即座に 200 を返す
    const before1 = db.cursor();
    const res1 = await rawRequest("/settings", {
      method: "PATCH",
      headers: jsonHeaders,
      body: JSON.stringify({ accountKind: "personal" }),
    });
    assert.equal(res1.status, 200);
    assert.equal(statusCalls, 1);
    const eventsBeforeResolve = db.since(before1);
    assert.ok(eventsBeforeResolve.some((e) => e.kind === "settings.changed"));
    assert.equal(
      eventsBeforeResolve.some((e) => e.kind === "cdp.status"),
      false,
      "cdp.status must not be emitted before driverStatus resolves",
    );

    // driverStatus 解決後に cdp.status が記録される
    resolveStatus({ state: "ready", target: "127.0.0.1:9222", openWorkers: 0 });
    let cdpEvent: { kind: string; body: string } | undefined;
    for (let i = 0; i < 40 && !cdpEvent; i++) {
      await new Promise((r) => setTimeout(r, 10));
      cdpEvent = db.since(before1).find((e) => e.kind === "cdp.status");
    }
    assert.ok(cdpEvent);
    assert.equal(JSON.parse(cdpEvent.body).state, "ready");

    // 2) driver.status() が失敗しても設定保存は成功し未処理の拒否を残さない
    const res2 = await rawRequest("/settings", {
      method: "PATCH",
      headers: jsonHeaders,
      body: JSON.stringify({ accountKind: "work" }),
    });
    assert.equal(res2.status, 200);
    await new Promise((r) => setTimeout(r, 20));
  });

  test("consecutive PATCH /settings does not let a slow earlier driver.status() overwrite newer cdp.status", async (t) => {
    let resolveFirst!: (s: DriverStatus) => void;
    let statusCalls = 0;
    const { db, rawRequest, login } = setupApi(t, {
      driverStatus: () => {
        statusCalls++;
        if (statusCalls === 1) {
          return new Promise<DriverStatus>((resolve) => {
            resolveFirst = resolve;
          });
        }
        return Promise.resolve({
          state: "ready",
          target: "https://copilot.cloud.microsoft/chat",
          openWorkers: 0,
        });
      },
    });
    const { authHeaders } = await login();
    const jsonHeaders = { ...authHeaders, "Content-Type": "application/json" };

    const beforeCursor = db.cursor();
    const patch1 = await rawRequest("/settings", {
      method: "PATCH",
      headers: jsonHeaders,
      body: JSON.stringify({ accountKind: "work", account: "" }),
    });
    assert.equal(patch1.status, 200);
    assert.equal(statusCalls, 1);

    const patch2 = await rawRequest("/settings", {
      method: "PATCH",
      headers: jsonHeaders,
      body: JSON.stringify({ accountKind: "personal", account: "" }),
    });
    assert.equal(patch2.status, 200);
    assert.equal(statusCalls, 2);

    // 2 回目の再評価結果（ready）が先に流れる
    let cdpEvents = db.since(beforeCursor).filter((e) => e.kind === "cdp.status");
    for (let i = 0; i < 40 && cdpEvents.length === 0; i++) {
      await new Promise((r) => setTimeout(r, 10));
      cdpEvents = db.since(beforeCursor).filter((e) => e.kind === "cdp.status");
    }
    assert.equal(cdpEvents.length, 1);
    assert.equal(JSON.parse(cdpEvents[0].body).state, "ready");

    // 遅れて完了した 1 回目の古い結果（error）が cdp.status を上書きしないこと
    resolveFirst({
      state: "error",
      target: "https://m365.cloud.microsoft/chat",
      detail: "SETUP_REQUIRED",
      openWorkers: 0,
    });
    await new Promise((r) => setTimeout(r, 30));

    const finalCdpEvents = db
      .since(beforeCursor)
      .filter((e) => e.kind === "cdp.status")
      .map((e) => JSON.parse(e.body).state as string);
    assert.equal(finalCdpEvents.at(-1), "ready");
    assert.equal(finalCdpEvents.includes("error"), false);
  });

  test("formatLaunchUrlLine outputs launch-url only when both COPILOT_HUB_NO_BROWSER=1 and COPILOT_HUB_PRINT_LAUNCH_URL=1", () => {
    const origin = "http://127.0.0.1:43127";
    const key = "secret-token-123";
    assert.equal(
      formatLaunchUrlLine(origin, key, {
        COPILOT_HUB_NO_BROWSER: "1",
        COPILOT_HUB_PRINT_LAUNCH_URL: "1",
      }),
      "launch-url http://127.0.0.1:43127/#token=secret-token-123",
    );
    assert.equal(
      formatLaunchUrlLine(origin, key, {
        COPILOT_HUB_NO_BROWSER: "1",
      }),
      null,
    );
    assert.equal(
      formatLaunchUrlLine(origin, key, {
        COPILOT_HUB_NO_BROWSER: "1",
        COPILOT_HUB_PRINT_LAUNCH_URL: "0",
      }),
      null,
    );
    assert.equal(
      formatLaunchUrlLine(origin, key, {
        COPILOT_HUB_NO_BROWSER: "1",
        COPILOT_HUB_PRINT_LAUNCH_URL: "true",
      }),
      null,
    );
    assert.equal(
      formatLaunchUrlLine(origin, key, {
        COPILOT_HUB_PRINT_LAUNCH_URL: "1",
      }),
      null,
    );
    assert.equal(
      formatLaunchUrlLine(origin, key, {
        COPILOT_HUB_NO_BROWSER: "0",
        COPILOT_HUB_PRINT_LAUNCH_URL: "1",
      }),
      null,
    );
    assert.equal(formatLaunchUrlLine(origin, key, {}), null);
  });
});
