// verify-copilot-hub Drive（ego-browser nodejs で実行する。Playwright ではない）。
// 起動は 03-Drive.ps1 が生成する entry.mjs から main(cfg) を呼ぶ。cfg は %TEMP%\<runToken>\drive\config.json。
// 終了コード: 0 = 合格 / 30 = 操作・検査の失敗 / 10 = 環境ブロック（Live の KMSI 切れ・職場モード未切替など。自律突破しない）。
// メールアドレス・テナント名・個人パスは出力しない（ログは 04/05 でさらにマスクする）。

const fs = await import("node:fs/promises");
const fsSync = await import("node:fs");
const nodePath = await import("node:path");
const crypto = await import("node:crypto");

const FENCE = "`".repeat(3);

class Fail extends Error {
  constructor(message, exitCode = 30) {
    super(message);
    this.exitCode = exitCode;
  }
}

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const sha256 = (buf) => crypto.createHash("sha256").update(buf).digest("hex");

// ページ側に仕込む観測器（CLS・CSP 違反・未捕捉例外）。CDP で新規ドキュメントごとに先に注入する。
const OBSERVER_SOURCE = `(() => {
  const s = (window.__verify = { cls: 0, rawShifts: 0, shifts: [], csp: [], errors: [] });
  try {
    new PerformanceObserver((list) => {
      for (const e of list.getEntries()) {
        s.rawShifts += e.value;
        if (e.hadRecentInput) continue;
        s.cls += e.value;
        s.shifts.push({
          value: Number(e.value.toFixed(5)),
          at: Math.round(e.startTime),
          nodes: (e.sources || []).map((x) => (x.node && x.node.nodeName ? x.node.nodeName + "." + String(x.node.className || "").slice(0, 40) : "?")),
        });
      }
    }).observe({ type: "layout-shift", buffered: true });
  } catch (e) { s.errors.push("observer:" + String(e)); }
  document.addEventListener("securitypolicyviolation", (e) => s.csp.push({ directive: e.violatedDirective, blocked: String(e.blockedURI).slice(0, 60) }));
  window.addEventListener("error", (e) => s.errors.push(String(e.message).slice(0, 200)));
  window.addEventListener("unhandledrejection", (e) => s.errors.push("unhandledrejection:" + String(e.reason).slice(0, 200)));
})();`;

export async function main(cfg) {
  const t0 = Date.now();
  // 進捗は ego-browser の出力（終了までため込まれる）とは別に、進捗ファイルへ即時追記する（Invoke-EgoDrive.ps1 が心拍として流す）
  const log = (...a) => {
    const line = [`[${((Date.now() - t0) / 1000).toFixed(1)}s]`, ...a.map((x) => (typeof x === "string" ? x : JSON.stringify(x)))].join(" ");
    console.log(line);
    try {
      fsSync.appendFileSync(cfg.progressFile, `${line}\n`, "utf8");
    } catch {
      /* 進捗ファイルが書けなくても検証自体は続ける */
    }
  };
  const masks = [cfg.live && cfg.live.account].filter(Boolean);
  const mask = (s) => {
    let out = String(s);
    for (const m of masks) out = out.split(m).join("<masked-account>");
    return out.replace(/[A-Za-z0-9._%+-]+@[A-Za-z0-9-]+(?:\.[A-Za-z0-9-]+)*\.[A-Za-z]{2,}/g, "<masked-account>").replace(/#token=[^\s"']+/g, "#token=<masked>");
  };
  const result = { tier: cfg.tier, features: {}, web: null, failures: [] };
  const web = {
    consoleErrors: [],
    pageErrors: [],
    httpErrors: [],
    failedRequests: [],
    cspViolations: [],
    cls: {},
    observedShiftsDuringFlow: 0,
  };
  result.web = web;
  let task = null;
  let code = 0;
  let current = null;

  const feature = (id, name) => {
    const f = { id, name, status: "RUNNING", assertions: 0, started: Date.now(), duration_ms: 0, screenshots: [], outputs: {}, notes: [] };
    result.features[id] = f;
    current = f;
    log(`== ${id} ${name}`);
    return f;
  };
  const check = (cond, message, exitCode = 30) => {
    if (!cond) throw new Fail(`${current ? current.id : "drive"}: ${message}`, exitCode);
    if (current) current.assertions++;
    log(`  ok  ${message}`);
  };

  const shot = async (page, name) => {
    if (masks.length) await maskDom(page, masks);
    const file = nodePath.join(cfg.screenshotDir, name).replaceAll("\\", "/");
    await page.screenshot({ path: file });
    if (current) current.screenshots.push(`screenshots/${name}`);
    log(`  shot ${name}`);
  };

  const drain = async (page) => {
    const events = await page.events();
    for (const e of events) {
      const p = e.params || {};
      switch (e.method) {
        case "Runtime.consoleAPICalled":
          if (p.type === "error" || p.type === "assert") {
            web.consoleErrors.push(mask((p.args || []).map((a) => a.value ?? a.description ?? a.type).join(" ").slice(0, 300)));
          }
          break;
        case "Runtime.exceptionThrown":
          web.pageErrors.push(mask(String(p.exceptionDetails?.exception?.description ?? p.exceptionDetails?.text ?? "exception").slice(0, 300)));
          break;
        case "Log.entryAdded": {
          const entry = p.entry || {};
          if (entry.level !== "error") break;
          const text = mask(String(entry.text || "").slice(0, 300));
          if (entry.source === "security" || /Content Security Policy/i.test(text)) web.cspViolations.push(text);
          else if (entry.source === "network") web.httpErrors.push({ status: 0, text });
          else web.consoleErrors.push(text);
          break;
        }
        case "Network.responseReceived": {
          const r = p.response || {};
          if (r.status >= 400) web.httpErrors.push({ status: r.status, url: mask(String(r.url).replace(/^https?:\/\/[^/]+/, "")) });
          break;
        }
        case "Network.loadingFailed":
          if (!p.canceled && p.blockedReason !== "inspector") web.failedRequests.push({ type: p.type, error: p.errorText, blocked: p.blockedReason ?? null });
          if (p.blockedReason === "csp") web.cspViolations.push(`blocked:${p.type}`);
          break;
        default:
          break;
      }
    }
  };

  const verifyState = (page) => page.evaluate(() => {
    const s = window.__verify;
    return s ? { cls: s.cls, rawShifts: s.rawShifts, shifts: s.shifts.slice(-10), csp: s.csp, errors: s.errors } : null;
  });

  // CLS をある操作の前後で測る（操作＝画面切替。描画が落ち着くまで待ってから差分を見る）
  const measureCls = async (page, key, action, settle) => {
    const before = await verifyState(page);
    if (!before) throw new Fail(`observer missing before ${key}`);
    await action();
    await settle();
    await sleep(1200);
    const after = await verifyState(page);
    const delta = Number((after.cls - before.cls).toFixed(4));
    web.cls[key] = delta;
    if (after.shifts.length > before.shifts.length) web.cls[`${key}:shifts`] = after.shifts.slice(before.shifts.length);
    for (const v of after.csp) if (!web.cspViolations.includes(JSON.stringify(v))) web.cspViolations.push(JSON.stringify(v));
    for (const v of after.errors) if (!web.pageErrors.includes(v)) web.pageErrors.push(mask(v));
    return delta;
  };

  const setViewport = async (page, width, height, mobile) => {
    await page.cdp("Emulation.setDeviceMetricsOverride", { width, height, deviceScaleFactor: 1, mobile });
    await page.cdp("Emulation.setTouchEmulationEnabled", { enabled: mobile });
  };

  const assertWebClean = (where) => {
    const counts = {
      consoleErrors: web.consoleErrors.length,
      pageErrors: web.pageErrors.length,
      httpErrors: web.httpErrors.length,
      failedRequests: web.failedRequests.length,
      cspViolations: web.cspViolations.length,
    };
    log(`  web counts @${where}`, JSON.stringify(counts));
    check(counts.consoleErrors === 0 && counts.pageErrors === 0, `console.error / pageerror = 0 (${where})`);
    check(counts.httpErrors === 0 && counts.failedRequests === 0, `HTTP 4xx/5xx・失敗リクエスト = 0 (${where})`);
    check(counts.cspViolations === 0, `CSP 違反 = 0 (${where})`);
  };

  const apiJson = async (page, url) => {
    const r = await page.fetch(url, { timeout: 10_000 });
    if (!r.ok) throw new Fail(`API ${url} -> ${r.status}`);
    return JSON.parse(r.body);
  };

  const waitFor = async (what, fn, timeoutMs, intervalMs = 500) => {
    const until = Date.now() + timeoutMs;
    let last;
    while (Date.now() < until) {
      last = await fn();
      if (last) return last;
      await sleep(intervalMs);
    }
    throw new Fail(`timeout waiting for ${what}`);
  };

  // data-verify 属性で 1 要素に印を付けてから実クリックする（同名ボタンが並ぶ手動手順で曖昧さを避ける）
  const tag = async (page, args) => {
    const ok = await page.evaluate(({ scopeSel, buttonText, tagName }) => {
      document.querySelectorAll(`[data-verify="${tagName}"]`).forEach((n) => n.removeAttribute("data-verify"));
      const scope = scopeSel ? document.querySelector(scopeSel) : document;
      if (!scope) return false;
      const btn = [...scope.querySelectorAll("button")].find((b) => b.textContent.trim() === buttonText);
      if (!btn) return false;
      btn.setAttribute("data-verify", tagName);
      return true;
    }, args);
    if (!ok) throw new Fail(`button not found: ${args.buttonText}`);
    return `[data-verify="${args.tagName}"]`;
  };

  // 手動フォールバック 1 段（プロンプト取得 → 回答貼り付け → 確定）
  const manualTurn = async (page, runId, turnId, expectInPrompt, answer, expectFile) => {
    const areaSel = `textarea[id="manual-${runId}-${turnId}"]`;
    await page.waitForSelector(areaSel, { state: "visible", timeout: 30_000 });
    const scope = `ol.manual:has(${areaSel})`;
    await page.click(await tag(page, { scopeSel: scope, buttonText: "プロンプトをコピー", tagName: `copy-${turnId}` }), { label: `copy ${turnId} prompt` });
    const prompt = await waitFor(`${turnId} prompt`, () => page.evaluate((sel) => {
      const ta = document.querySelector(sel)?.closest("ol.manual")?.querySelector("textarea.manual-prompt");
      return ta && ta.value ? ta.value : null;
    }, areaSel), 15_000);
    for (const s of expectInPrompt) check(prompt.includes(s), `${turnId} のプロンプトに「${s.slice(0, 24)}」を含む`);
    if (expectFile) {
      const files = await page.evaluate((sel) => [...(document.querySelector(sel)?.closest("ol.manual")?.querySelectorAll(".manual-note code") ?? [])].map((c) => c.textContent), areaSel);
      check(files.includes(expectFile), `${turnId} の手順 2 に添付ファイル名を表示`);
    }
    await page.fill(areaSel, answer);
    await page.click(await tag(page, { scopeSel: scope, buttonText: "確定", tagName: `confirm-${turnId}` }), { label: `confirm ${turnId} answer` });
    await waitFor(`${turnId} confirmed`, () => page.evaluate((sel) => !document.querySelector(sel), areaSel), 20_000);
    check(true, `${turnId} の回答を確定`);
    return prompt;
  };

  const runIdFromPlan = async (page) => {
    const id = await waitFor("plan manual step", () => page.evaluate(() => {
      const ta = [...document.querySelectorAll("textarea.manual-answer")].find((t) => /^manual-.+-plan$/.test(t.id));
      return ta ? ta.id.replace(/^manual-/, "").replace(/-plan$/, "") : null;
    }), 30_000);
    return id;
  };

  const newThread = async (page) => {
    await page.click('loc=role:button[name="新しいスレッド"]', { label: "new thread" });
    await page.waitForSelector('textarea[placeholder^="指示を入力"]', { state: "visible", timeout: 15_000 });
  };

  // 自己ガード：ego-browser nodejs のスクリプトは ego lite の常駐プロセス内で動き、ウォッチドッグが CLI を止めても
  // 続いてしまう。期限超過・停止ファイル・作業フォルダー削除（05-Cleanup）のどれかで、この実行環境だけを終わらせる。
  const guard = setInterval(() => {
    let reason = null;
    if (Date.now() > cfg.deadlineEpochMs) reason = "deadline";
    else {
      try {
        if (fsSync.existsSync(cfg.stopFile)) reason = "stop-file";
        else if (!fsSync.existsSync(nodePath.dirname(cfg.stopFile))) reason = "work-dir-removed";
      } catch {
        reason = "guard-error";
      }
    }
    if (reason) {
      log(`self-guard stop: ${reason}`);
      process.exit(40);
    }
  }, 1000);
  try {
    task = await taskSpace(cfg.spaceName);
    const page = task.page("p1");
    log("task space", task.spaceId);
    await page.cdp("egoAutomated.disable");
    for (const m of ["Page.enable", "Runtime.enable", "Log.enable", "Network.enable"]) await page.cdp(m);
    await page.cdp("Page.addScriptToEvaluateOnNewDocument", { source: OBSERVER_SOURCE });
    await setViewport(page, 1280, 900, false);

    // ---------------- F-01 レベル 0 手動導線（1280x900 → 390x844）
    const f1 = feature("F-01", "配布 ZIP 実入口からのレベル 0 手動導線（添付・計画・ワーカー・統合・記憶承認）と Web 必須検査");
    await page.goto(cfg.launchUrl, { timeout: 30_000 });
    await page.waitForSelector('textarea[placeholder^="指示を入力"]', { state: "visible", timeout: 20_000 });
    await page.waitForLoadState("load");
    await sleep(1500);
    let st = await verifyState(page);
    check(st !== null, "観測器（CLS/CSP）がページに注入された");
    web.cls["initial@1280"] = Number(st.cls.toFixed(4));
    check(st.cls === 0, `初回表示 CLS = 0.0000 @1280 (${st.cls.toFixed(4)})`);
    const health = await apiJson(page, "/api/v1/health");
    check(health.ok === true && health.automation === false, "health: ok・自動操作 OFF（手動モード）");
    check(health.version === cfg.version, `health: 版 ${cfg.version} が配布物と一致`);
    check(health.cdp && health.cdp.state === "offline", "health: 専用 Edge 未接続（offline）");
    check(await page.evaluate(() => document.body.innerText.includes("手動モード")), "ヘッダーに「手動モード」");
    await shot(page, "F-01-01-empty-1280.png");

    // 添付（日本語・&・%・空白・括弧入りの合成ファイル）
    await page.setInputFiles('form[aria-label="指示の入力"] input[type=file]', [cfg.fixture.path]);
    const chip = await waitFor("attachment chip ready", () => page.evaluate((name) => {
      const li = [...document.querySelectorAll("li.dchip")].find((n) => n.querySelector(".dchip-name")?.textContent === name);
      if (!li) return null;
      if (li.classList.contains("bad")) return { bad: li.textContent };
      return li.querySelector(".dchip-state") ? null : { ok: true };
    }, cfg.fixture.name), 20_000);
    check(chip.ok === true, `合成添付「${cfg.fixture.name}」がアップロード済み`);
    const request = `【検証用・100%架空】添付の架空議事メモ（A&B 架空商事・達成率 100%）を論点と ToDo に分けて整理して。run-tag ${cfg.runToken}`;
    await page.fill('textarea[placeholder^="指示を入力"]', request);
    await page.click('loc=role:button[name="送信"]', { label: "send request" });
    const runId = await runIdFromPlan(page);
    check(/^[A-Za-z0-9_-]+$/.test(runId), "運行表（run）が開始し、計画段が手動待ちになった");
    await shot(page, "F-01-02-plan-manual-1280.png");

    const planAnswer = `2 つに分けて進めます（100% 架空）。\n${FENCE}json\n${JSON.stringify({
      hub: 1,
      run: runId,
      mode: "delegate",
      concurrency: 2,
      tasks: [
        { id: "T1", title: "論点の整理（架空）", model: "auto", prompt: "添付の架空議事メモから論点を 3 つ挙げる", attachments: [cfg.fixture.name], dependsOn: [] },
        { id: "T2", title: "ToDo の整理（架空）", model: "auto", prompt: "架空議事メモの ToDo を担当つきで並べる", attachments: [], dependsOn: [] },
      ],
    })}\n${FENCE}`;
    await manualTurn(page, runId, "plan", [request.slice(0, 30), runId], planAnswer, cfg.fixture.name);
    await manualTurn(page, runId, "T1", ["添付の架空議事メモから論点"], "T1 の回答（架空）：論点は 予算・日程・体制 の 3 つ。", cfg.fixture.name);
    await manualTurn(page, runId, "T2", ["ToDo を担当つき"], "T2 の回答（架空）：ToDo は 見積更新（担当 A）・日程確定（担当 B）。", null);

    const memoryLine = `架空案件 V-${cfg.runToken.slice(-6)} の検証メモを整理した（100% 架空）`;
    const finalText = "【架空】最終回答：論点は 予算・日程・体制、ToDo は 見積更新と日程確定です。 [W1][W2]";
    // 統合テストが回答 HTML からの変換結果と照合する同一の表を、配布版の手動入力から表示する。
    const answerTable = (await fs.readFile(new URL("../../fixtures/answer-table.md", import.meta.url), "utf8")).trim();
    const finalAnswer = `${finalText}\n\n${answerTable}\n\n${FENCE}json\n${JSON.stringify({
      hub: 1,
      run: runId,
      action: "final",
      memory_proposals: [{ target: "CONTEXT.md", op: "add", category: "検証", line: memoryLine, reason: "verify-copilot-hub の合成データ" }],
    })}\n${FENCE}`;
    await manualTurn(page, runId, "integrate-1", [request.slice(0, 30), "T1 の回答（架空）", "T2 の回答（架空）"], finalAnswer, null);

    await waitFor("final answer", () => page.evaluate((t) => [...document.querySelectorAll(".answer")].some((n) => n.textContent.includes(t.slice(0, 20))), finalText), 30_000);
    check(true, "最終回答（統合）が運行表に表示された");
    const checkTable = async (width) => {
      const rows = await page.evaluate(() => Array.from(document.querySelectorAll(".answer .md-table tr"),
        (row) => Array.from(row.cells, (cell) => cell.textContent)));
      check(JSON.stringify(rows) === JSON.stringify([
        ["作業", "担当", "備考"], ["見積更新", "A", "予算 | 体制"], ["日程確定", "B", "候補を確認 連絡"],
        ["<FY27>", "<TBD>", "5~7 / 8~9"],
        ["A\\|B", "120", "A|B A\\|B A\\\\|B A\\\\\\|B"],
      ]), `最終回答が 5 行 3 列の表になり、全セルの値が一致 @${width}`);
      const code = await page.evaluate(() => document.querySelector(".answer .md-table td code")?.textContent);
      check(code === [0, 1, 2, 3].map(n => "A" + "\\".repeat(n) + "|B").join(" "),
        `コード内の縦棒直前のバックスラッシュが 0〜3 本のまま @${width}`);
      check(await page.evaluate(() => !document.querySelector(".answer .md-table del")),
        `数値範囲に取り消し線が付かない @${width}`);
    };
    await checkTable(1280);
    const card = await waitFor("memory proposal card", () => page.evaluate(() => {
      const c = [...document.querySelectorAll("section.card")].find((n) => n.textContent.includes("記憶の更新提案"));
      return c ? { text: c.textContent, adds: [...c.querySelectorAll(".diff-add")].map((n) => n.textContent) } : null;
    }), 20_000);
    check(card.text.includes("CONTEXT.md"), "記憶の更新提案の対象が CONTEXT.md");
    check(card.adds.some((a) => a.includes(memoryLine)), "提案の差分（追加行）に合成の記憶行が出ている");
    await shot(page, "F-01-03-final-and-diff-1280.png");
    await page.click(await tag(page, { scopeSel: null, buttonText: "承認して反映", tagName: "approve" }), { label: "approve memory proposal" });
    await waitFor("proposal approved", () => page.evaluate(() => !!document.querySelector("p.decided.ok")), 20_000);
    check(true, "承認して反映 → 「反映済み」");
    await shot(page, "F-01-04-approved-1280.png");

    // データ領域の Markdown 正本と退避（旧版）を実ファイルで確かめる
    const memDir = nodePath.join(cfg.dataDir, "memory");
    const canonical = await fs.readFile(nodePath.join(memDir, "canonical", "CONTEXT.md"));
    check(canonical.toString("utf8").includes(memoryLine), "データ領域 canonical/CONTEXT.md に承認行が書かれた");
    const versions = (await fs.readdir(nodePath.join(memDir, "archive", "versions"))).filter((n) => /^CONTEXT_.+\.md$/.test(n));
    check(versions.length >= 1, "archive/versions に CONTEXT の旧版が退避された");
    const archived = await fs.readFile(nodePath.join(memDir, "archive", "versions", versions[versions.length - 1]));
    check(!archived.toString("utf8").includes(memoryLine), "退避した旧版には承認行が無い（承認前の内容）");
    f1.outputs["CONTEXT.md"] = sha256(canonical);
    f1.outputs["archive-CONTEXT.md"] = sha256(archived);
    await fs.writeFile(nodePath.join(cfg.outputDir, "CONTEXT.md"), canonical);

    // 画面切替の CLS（1280）
    await measureCls(page, "chat->memory@1280", () => page.click("loc=href:/#/memory", { label: "open memory" }),
      () => waitText(page, "CONTEXT.md"));
    check(await page.evaluate((l) => document.body.innerText.includes(l), memoryLine), "長期記憶の画面に承認行が出ている");
    await shot(page, "F-01-05-memory-1280.png");
    await measureCls(page, "memory->settings@1280", () => page.click("loc=href:/#/settings", { label: "open settings" }),
      () => page.waitForSelector('loc=role:group[name="自動操作"]', { timeout: 15_000 }));
    await shot(page, "F-01-06-settings-1280.png");
    await measureCls(page, "settings->chat@1280", () => page.click("nav.tnav a", { label: "open thread" }),
      () => page.waitForSelector(".answer", { timeout: 15_000 }));
    for (const [k, v] of Object.entries(web.cls)) if (!k.includes(":")) check(v === 0, `CLS = 0.0000 (${k}: ${v.toFixed(4)})`);
    await drain(page);
    assertWebClean("F-01 desktop");

    // 390x844（モバイル幅で再読み込み → 初回 CLS → ドロワー経由の画面切替）
    await setViewport(page, 390, 844, true);
    await page.reload({ timeout: 30_000 });
    await page.waitForSelector(".answer", { timeout: 20_000 });
    await sleep(1500);
    st = await verifyState(page);
    web.cls["initial@390"] = Number(st.cls.toFixed(4));
    check(st.cls === 0, `初回表示 CLS = 0.0000 @390 (${st.cls.toFixed(4)})`);
    const overflow = await page.evaluate(() => document.documentElement.scrollWidth - document.documentElement.clientWidth);
    check(overflow <= 0, `390 幅で横はみ出し無し (${overflow}px)`);
    await checkTable(390);
    await shot(page, "F-01-07-chat-390.png");
    await page.click('loc=role:button[name="メニューを開く"]', { label: "open drawer" });
    await waitDrawer(page);
    await shot(page, "F-01-08-drawer-390.png");
    await measureCls(page, "chat->memory@390", () => page.click("loc=href:/#/memory", { label: "open memory" }),
      () => waitText(page, "CONTEXT.md"));
    await shot(page, "F-01-09-memory-390.png");
    await page.click('loc=role:button[name="メニューを開く"]', { label: "open drawer" });
    await waitDrawer(page);
    await measureCls(page, "memory->settings@390", () => page.click("loc=href:/#/settings", { label: "open settings" }),
      () => page.waitForSelector('loc=role:group[name="自動操作"]', { timeout: 15_000 }));
    await shot(page, "F-01-10-settings-390.png");
    for (const k of ["chat->memory@390", "memory->settings@390"]) check(web.cls[k] === 0, `CLS = 0.0000 (${k}: ${web.cls[k].toFixed(4)})`);
    await drain(page);
    assertWebClean("F-01 mobile");
    f1.status = "PASS";
    f1.duration_ms = Date.now() - f1.started;

    // ---------------- F-02 自動操作・職場モードの接続
    await setViewport(page, 1280, 900, false);
    await page.reload({ timeout: 30_000 });
    await page.waitForSelector('loc=role:group[name="自動操作"]', { timeout: 20_000 });
    if (cfg.tier === "fast") await runF02Fast(page, { feature, check, shot, drain, assertWebClean, apiJson, waitFor, tag, newThread, runIdFromPlan, cfg, log });
    else await runF02Live(page, { feature, check, shot, drain, assertWebClean, apiJson, waitFor, tag, newThread, cfg, log, Fail, masks, sha256 });
    current.status = "PASS";
    current.duration_ms = Date.now() - current.started;
  } catch (e) {
    code = e instanceof Fail ? e.exitCode : 30;
    const message = mask(e && e.message ? e.message : String(e));
    result.failures.push(message);
    if (current && current.status === "RUNNING") current.status = "FAIL";
    log("FAIL", message);
    try {
      if (task) await task.page("p1").screenshot({ path: nodePath.join(cfg.screenshotDir, "FAIL-last.png").replaceAll("\\", "/") });
    } catch {
      /* 失敗時のスクショは取れなくても続行 */
    }
  } finally {
    for (const f of Object.values(result.features)) if (!f.duration_ms) f.duration_ms = Date.now() - f.started;
    await fs.writeFile(cfg.resultPath, JSON.stringify(result, null, 2), "utf8");
    if (task) {
      try {
        await task.finish({ keep: [] });
        log("task space finished");
      } catch (e) {
        log("task space finish failed", mask(String(e)));
      }
    }
  }
  clearInterval(guard);
  log(code === 0 ? "DRIVE-PASS" : `DRIVE-FAIL exit ${code}`);
  process.exitCode = code;
}

// ドロワーの開くアニメーションが終わる（左端が 0 に着いて止まる）まで待つ
async function waitDrawer(page) {
  await page.waitForSelector('aside.side[role="dialog"]', { state: "visible", timeout: 10_000 });
  let prev = null;
  for (let i = 0; i < 40; i++) {
    const left = await page.evaluate(() => Math.round(document.querySelector("aside.side").getBoundingClientRect().left));
    if (left === 0 && prev === 0) return;
    prev = left;
    await new Promise((r) => setTimeout(r, 100));
  }
  throw new Error("drawer did not settle");
}

async function waitText(page, text, timeout = 15_000) {
  await page.waitForFunction((t) => document.body.innerText.includes(t), text, { timeout });
}

async function maskDom(page, masks) {
  await page.evaluate((list) => {
    const walker = document.createTreeWalker(document.body, NodeFilter.SHOW_TEXT);
    for (let n = walker.nextNode(); n; n = walker.nextNode()) for (const m of list) if (n.nodeValue.includes(m)) n.nodeValue = n.nodeValue.split(m).join("<masked-account>");
    for (const input of document.querySelectorAll("input")) for (const m of list) if (input.value.includes(m)) input.style.color = "transparent";
  }, masks);
}

// F-02 Fast：設定画面の実 UI 状態遷移（検証表示・未保存時の無効化・元に戻す）と依頼の中止導線
async function runF02Fast(page, h) {
  const { feature, check, shot, drain, assertWebClean, apiJson, waitFor, tag, newThread, runIdFromPlan, cfg } = h;
  feature("F-02", "自動操作・接続設定の実 UI 状態遷移（検証表示・未保存時の無効化・取り消し）と依頼の中止導線");
  const bodyHas = (s) => page.evaluate((x) => document.body.innerText.includes(x), s);
  const disabled = (label) => page.evaluate((l) => {
    const b = [...document.querySelectorAll("button")].find((n) => n.textContent.trim() === l);
    return b ? b.disabled : null;
  }, label);
  const siteSel = 'input[placeholder="空欄＝ローカルのみ"]';
  const accountSel = await page.evaluate(() => {
    const row = [...document.querySelectorAll(".frow-s")].find((r) => /アカウント$/.test(r.querySelector(".frow-l")?.textContent.trim() ?? "") && !r.querySelector(".seg"));
    const input = row?.querySelector("input");
    if (input) input.setAttribute("data-verify", "account");
    return input ? '[data-verify="account"]' : null;
  });
  check(accountSel !== null, "設定 → 接続 に職場アカウントの入力欄");
  check(await bodyHas("未接続"), "専用 Edge の状態が「未接続」");
  check((await disabled("専用 Edge を開く")) === true, "未設定のあいだ「専用 Edge を開く」は押せない");
  check((await disabled("フォルダーを初期化")) === true, "未設定のあいだ「フォルダーを初期化」は押せない");
  check(await page.evaluate(() => {
    const t = document.querySelector("p.sp-need")?.textContent ?? "";
    return t.includes("職場アカウント") && t.includes("サイト URL");
  }), "足りない項目（職場アカウント・サイト URL）が横に表示される");
  check((await disabled("保存")) === true, "変更が無いあいだ「保存」は押せない");

  await page.fill(siteSel, "http://verify.example.com/sites/verify-sandbox");
  await waitFor("site validation error", () => page.evaluate(() => [...document.querySelectorAll("p.ferr")].some((n) => n.textContent.includes("https://"))), 5_000);
  check(true, "http:// のサイト URL に検証エラーを表示");
  check((await disabled("保存")) === true, "検証エラーのあいだ「保存」は押せない");
  await shot(page, "F-02-01-invalid-site-1280.png");

  await page.fill(siteSel, "https://verify.example.com/sites/verify-sandbox");
  await page.fill(accountSel, "verify-user");
  await page.click(await tag(page, { scopeSel: '[aria-label="自動操作"]', buttonText: "ON", tagName: "auto-on" }), { label: "automation on" });
  await waitFor("dirty count 3", () => bodyHas("未保存の変更 3 件"), 5_000);
  check(true, "未保存の変更 3 件（サイト URL・アカウント・自動操作）");
  check((await disabled("専用 Edge を開く")) === true && (await disabled("フォルダーを初期化")) === true, "未保存のあいだ SharePoint 操作は押せない");
  check((await disabled("保存")) === false, "検証が通ると「保存」が押せる");
  await shot(page, "F-02-02-unsaved-1280.png");

  await page.click(await tag(page, { scopeSel: ".savebar", buttonText: "元に戻す", tagName: "revert" }), { label: "revert settings" });
  await waitFor("reverted", () => bodyHas("変更はありません"), 5_000);
  check(await page.evaluate((s) => document.querySelector(s).value === "", siteSel), "元に戻す → 入力が保存済みの値（空欄）へ戻る（接続設定の取り消し導線）");
  let settings = await apiJson(page, "/api/v1/settings");
  check(settings.automation === false && settings.site === "", "サーバー側の設定は変わっていない（自動操作 OFF・サイト空欄）");

  await page.fill(siteSel, "https://verify.example.com/sites/verify-sandbox");
  await page.fill(accountSel, "verify-user");
  await page.click(await tag(page, { scopeSel: ".savebar", buttonText: "保存", tagName: "save" }), { label: "save settings" });
  await waitFor("saved", () => bodyHas("保存しました"), 10_000);
  settings = await apiJson(page, "/api/v1/settings");
  check(settings.site === "https://verify.example.com/sites/verify-sandbox" && settings.account === "verify-user", "保存 → サーバーの設定に反映");
  await waitFor("sp buttons enabled", async () => (await disabled("専用 Edge を開く")) === false && (await disabled("フォルダーを初期化")) === false, 5_000);
  check(true, "保存後は「専用 Edge を開く」「フォルダーを初期化」が押せる");
  await shot(page, "F-02-03-saved-1280.png");
  // 後片付け：サイト URL を空欄に戻して保存（自動同期を走らせない）
  await page.fill(siteSel, "");
  await page.click(await tag(page, { scopeSel: ".savebar", buttonText: "保存", tagName: "save" }), { label: "save settings" });
  await waitFor("saved again", async () => (await apiJson(page, "/api/v1/settings")).site === "", 10_000);
  check(true, "サイト URL を空欄に戻して保存（ローカルのみへ復帰）");

  // 依頼の中止導線（手動モードの計画待ちから「中止」）
  await newThread(page);
  await page.fill('textarea[placeholder^="指示を入力"]', `【検証用・架空】中止の確認だけを行う依頼 ${cfg.runToken}`);
  await page.click('loc=role:button[name="送信"]', { label: "send request" });
  const runId = await runIdFromPlan(page);
  check(runId.length > 0, "中止確認用の依頼が計画の手動待ちになった");
  await page.click(await tag(page, { scopeSel: 'form[aria-label="指示の入力"]', buttonText: "中止", tagName: "stop" }), { label: "cancel run" });
  await waitFor("run cancelled", () => page.evaluate(() => !document.querySelector("textarea.manual-answer") && !document.querySelector("button.stop")), 15_000);
  const thread = await waitFor("cancelled status", async () => {
    const id = decodeURIComponent((await page.url()).split("#/")[1]?.split("/").pop() ?? "");
    if (!id) return null;
    const snap = await apiJson(page, `/api/v1/threads/${encodeURIComponent(id)}`);
    const run = (snap.runs || []).find((r) => r.id === runId);
    return run && run.status === "cancelled" ? run : null;
  }, 15_000);
  check(thread.status === "cancelled", "サーバーの run 状態が cancelled");
  await shot(page, "F-02-04-cancelled-1280.png");
  await drain(page);
  assertWebClean("F-02 fast");
}

// F-02 Live：自宅実 M365 Copilot（職場モード）へ自動接続し、合成依頼 1 往復を実送信・回収・記憶提案承認まで
async function runF02Live(page, h) {
  const { feature, check, shot, drain, assertWebClean, apiJson, waitFor, tag, newThread, cfg, log, Fail, sha256 } = h;
  const f = feature("F-02", "職場モードの自動操作：専用 Edge（KMSI）接続 → 合成依頼 1 往復 → 回答・記憶提案・承認");
  const bodyHas = (s) => page.evaluate((x) => document.body.innerText.includes(x), s);
  const accountSel = await page.evaluate(() => {
    const row = [...document.querySelectorAll(".frow-s")].find((r) => /アカウント$/.test(r.querySelector(".frow-l")?.textContent.trim() ?? "") && !r.querySelector(".seg"));
    const input = row?.querySelector("input");
    if (input) input.setAttribute("data-verify", "account");
    return input ? '[data-verify="account"]' : null;
  });
  check(accountSel !== null, "設定 → 接続 に職場アカウントの入力欄");
  await page.click(await tag(page, { scopeSel: '[aria-label="自動操作"]', buttonText: "ON", tagName: "auto-on" }), { label: "automation on" });
  await page.click(await tag(page, { scopeSel: '[aria-label="アカウント種別"]', buttonText: "職場（M365）", tagName: "kind-work" }), { label: "work account kind" });
  await page.fill(accountSel, cfg.live.account);
  const portSel = await page.evaluate(() => {
    const row = [...document.querySelectorAll(".frow-s")].find((r) => r.querySelector(".frow-l")?.textContent.trim() === "CDP ポート");
    const input = row?.querySelector("input");
    if (input) input.setAttribute("data-verify", "cdp-port");
    return input ? '[data-verify="cdp-port"]' : null;
  });
  check(portSel !== null, "CDP ポートの入力欄");
  await page.fill(portSel, String(cfg.live.cdpPort));
  await page.click(await tag(page, { scopeSel: ".savebar", buttonText: "保存", tagName: "save" }), { label: "save settings" });
  await waitFor("saved", () => bodyHas("保存しました"), 10_000);
  const settings = await apiJson(page, "/api/v1/settings");
  check(settings.automation === true && settings.accountKind === "work" && settings.cdpPort === cfg.live.cdpPort, "自動操作 ON・職場・CDP ポートを保存");
  await shot(page, "F-02-L1-settings-saved-1280.png");

  // 専用 Edge に接続（Hub が COPILOT_HUB_EDGE_PROFILE_DIR の KMSI プロファイルで起動する）
  await page.waitForSelector('loc=role:button[name="Edge に接続"]', { state: "visible", timeout: 15_000 });
  await page.click('loc=role:button[name="Edge に接続"]', { label: "connect edge" });
  let lastState = "";
  let since = Date.now();
  const ready = await waitFor("cdp ready", async () => {
    const hl = await apiJson(page, "/api/v1/health");
    const s = hl.cdp ? hl.cdp.state : "";
    if (s !== lastState) {
      log("  cdp state", s);
      lastState = s;
      since = Date.now();
    }
    if (s === "ready") return true;
    if (["signin_required", "account_mismatch", "work_mode_required", "profile_mismatch"].includes(s) && Date.now() - since > 45_000) {
      throw new Fail(`DOCTOR_BLOCKED: dedicated Edge state ${s}（KMSI・職場モード・アカウントを本人が確認する）`, 10);
    }
    return null;
  }, 150_000, 1500);
  check(ready === true, "専用 Edge の Copilot に接続（ready）");
  await moveEdgeOffscreen(cfg.live.cdpPort, log);
  await shot(page, "F-02-L2-connected-1280.png");

  // 合成依頼（4KB 以内・既定 auto・直接回答を依頼）
  await newThread(page);
  const request = cfg.live.request;
  check(Buffer.byteLength(request, "utf8") <= 4096, "合成依頼は 4KB 以内");
  await page.fill('textarea[placeholder^="指示を入力"]', request);
  await page.click('loc=role:button[name="送信"]', { label: "send request" });
  const threadId = await waitFor("thread id", async () => decodeURIComponent((await page.url()).split("#/")[1]?.split("/").pop() ?? "") || null, 15_000);
  let retried = false;
  let lastLog = 0;
  const run = await waitFor("run done", async () => {
    const snap = await apiJson(page, `/api/v1/threads/${encodeURIComponent(threadId)}`);
    const r = (snap.runs || [])[0];
    if (!r) return null;
    if (Date.now() - lastLog > 15_000) {
      log("  run", r.status, (r.turns || []).map((t) => `${t.turnId}:${t.status}${t.reason ? "/" + t.reason : ""}`).join(" "));
      lastLog = Date.now();
    }
    if (r.status === "done") return { run: r, snap };
    if (r.status === "cancelled" || r.status === "failed") throw new Fail(`run ended ${r.status}`);
    if (r.status === "needs_attention") {
      if (retried) throw new Fail(`run needs_attention after 1 retry: ${(r.turns || []).map((t) => t.reason).filter(Boolean).join(",")}`);
      const hasRetry = await page.evaluate(() => [...document.querySelectorAll("button")].some((b) => b.textContent.trim() === "再試行"));
      if (!hasRetry) throw new Fail(`run needs_attention without retry: ${(r.turns || []).map((t) => t.reason).filter(Boolean).join(",")}`);
      retried = true;
      log("  retry once");
      await page.click(await tag(page, { scopeSel: null, buttonText: "再試行", tagName: "retry" }), { label: "retry once" });
    }
    return null;
  }, 600_000, 3000);
  check(run.run.status === "done", `運行表が完了（done${retried ? "・再試行 1 回" : ""}）`);
  const final = (run.snap.messages || []).find((m) => m.runId === run.run.id && m.label === "final");
  check(!!final && final.text.trim().length > 0, "最終回答が生成された");
  await page.waitForSelector(".answer", { timeout: 15_000 });
  const cells = await page.evaluate(() => Array.from(document.querySelectorAll(".answer .md-table tr"),
    row => Array.from(row.cells, cell => cell.textContent.trim())));
  check(JSON.stringify(cells) === JSON.stringify([
    ["項目", "内容"], ["試作締切", "2099-02-01"], ["見積担当", "A"],
  ]), "実際の Copilot から回収した表の見出し・締切・担当が各セルに表示された");
  const rendered = await page.evaluate(() => document.querySelector(".answer")?.innerText || "");
  check([rendered, final.text].every(text => !text.includes(run.run.id) && !text.includes('"memory_proposals"')),
    "最終回答の画面と保存本文の両方に内部制御 JSON が混入していない");
  await shot(page, "F-02-L3-answer-1280.png");
  const hasCard = await waitFor("memory proposal", () => page.evaluate(() => [...document.querySelectorAll("section.card")].some((n) => n.textContent.includes("記憶の更新提案"))), 20_000);
  check(hasCard === true, "長期記憶の更新提案に到達");

  // 承認前：この run の保留提案と、正本・退避版の現物スナップショット
  const memRoot = nodePath.join(cfg.dataDir, "memory");
  const memDir = nodePath.join(memRoot, "canonical");
  const versionsDir = nodePath.join(memRoot, "archive", "versions");
  const listVersions = async () => (fsSync.existsSync(versionsDir) ? await fs.readdir(versionsDir) : []);
  const pendingBefore = (await apiJson(page, "/api/v1/memory/proposals?status=pending")).filter((p) => p.runId === run.run.id);
  check(pendingBefore.length >= 1, `この run の記憶更新提案が保留中（${pendingBefore.length} 件）`);
  const before = {};
  for (const name of await fs.readdir(memDir)) if (name.endsWith(".md")) before[name] = await fs.readFile(nodePath.join(memDir, name));
  const versionsBefore = new Set(await listVersions());

  await page.click(await tag(page, { scopeSel: null, buttonText: "承認して反映", tagName: "approve" }), { label: "approve memory proposal" });
  await waitFor("proposal approved", () => page.evaluate(() => !!document.querySelector("p.decided.ok")), 20_000);
  check(true, "承認して反映 → 「反映済み」");
  await shot(page, "F-02-L4-approved-1280.png");

  // 承認後：承認した提案の対象正本に提案行が実ファイルで反映され、承認前から変化し、旧版が退避されたことを確かめる
  const ids = new Set(pendingBefore.map((p) => p.id));
  const approved = (await apiJson(page, "/api/v1/memory/proposals?status=all")).filter((p) => ids.has(p.id) && p.status === "approved");
  check(approved.length >= 1, `承認した提案がサーバーで approved（${approved.length} 件）`);
  const versionsAfter = (await listVersions()).filter((n) => !versionsBefore.has(n));
  for (const p of approved) {
    const target = String(p.target);
    check(/^(CONTEXT|INDEX|METHODS|RULES)\.md$/.test(target), `承認した提案の対象が正本ファイル（${target}）`);
    const after = await fs.readFile(nodePath.join(memDir, target));
    const afterText = after.toString("utf8");
    const added = (p.diff || []).filter((d) => d.added).flatMap((d) => String(d.value).split(/\r?\n/)).map((l) => l.trim()).filter(Boolean);
    check(added.length >= 1, `${target} の提案に追加行がある（${added.length} 行）`);
    for (const line of added) check(afterText.includes(line), `${target} の正本に提案行が反映された`);
    check(!before[target] || sha256(before[target]) !== sha256(after), `${target} の正本が承認前スナップショットから変化した`);
    const stem = target.replace(/\.md$/, "");
    const archivedName = versionsAfter.filter((n) => n.startsWith(`${stem}_`) && n.endsWith(".md")).sort().pop();
    check(!!archivedName, `${target} の旧版が archive/versions に退避された`);
    const archived = await fs.readFile(nodePath.join(versionsDir, archivedName));
    const archivedText = archived.toString("utf8");
    check(added.every((line) => !archivedText.includes(line)), `${target} の退避版は承認前の内容（提案行を含まない）`);
    f.notes.push(`approved ${target} +${added.length}`);
  }

  // 承認後の正本一式と最終回答を outputs/ へ同名で実ファイル保存し、保存したバイト列の SHA-256 を output_sha256 にする。
  // 個人パス・メール・実テナント名が混ざっていればマスクしてから保存する（保存物と記録ハッシュは常に一致）。
  const sanitize = (text) => {
    let s = String(text);
    for (const m of h.masks || []) s = s.split(m).join("<masked-account>");
    return s
      .replace(/[A-Za-z0-9._%+-]+@[A-Za-z0-9-]+(?:\.[A-Za-z0-9-]+)*\.[A-Za-z]{2,}/g, "<masked-account>")
      .replace(/(?:\b[A-Za-z]:|\/[a-z])(?:\\|\/)Users(?:\\|\/)(?!Public\b|Default\b)[^\\/\s"'`<>]+/gi, "%USERPROFILE%")
      .replace(/\b[a-z0-9][a-z0-9-]*\.share[p]oint\.com\b/gi, "<masked-tenant>")
      .replace(new RegExp(`\\b[a-z0-9-]+\\.${["on", "microsoft"].join("")}\\.com\\b`, "gi"), "<masked-tenant>");
  };
  const save = async (name, text) => {
    const clean = sanitize(text);
    if (clean !== String(text)) f.notes.push(`masked ${name}`);
    const buf = Buffer.from(clean, "utf8");
    await fs.writeFile(nodePath.join(cfg.outputDir, name), buf);
    const back = await fs.readFile(nodePath.join(cfg.outputDir, name));
    check(sha256(back) === sha256(buf) && sanitize(back.toString("utf8")) === back.toString("utf8"), `outputs/${name} を保存（個人情報なし）`);
    f.outputs[name] = sha256(back);
  };
  for (const name of (await fs.readdir(memDir)).filter((n) => n.endsWith(".md")).sort()) {
    await save(`live-${name}`, (await fs.readFile(nodePath.join(memDir, name))).toString("utf8"));
  }
  for (const p of approved) check(!!f.outputs[`live-${p.target}`], `承認対象 ${p.target} の承認後正本を証跡に保存`);
  await save("final-answer.txt", final.text);
  await drain(page);
  assertWebClean("F-02 live");
}

// 専用 Edge のウィンドウを画面外（-32000,0）へ移す（前景作業を奪わない）。失敗しても検証は続ける
async function moveEdgeOffscreen(port, log) {
  try {
    const version = await (await fetch(`http://127.0.0.1:${port}/json/version`)).json();
    const targets = await (await fetch(`http://127.0.0.1:${port}/json/list`)).json();
    const ws = new WebSocket(version.webSocketDebuggerUrl);
    await new Promise((ok, ng) => {
      ws.onopen = ok;
      ws.onerror = ng;
    });
    let id = 0;
    const call = (method, params) => new Promise((ok) => {
      const my = ++id;
      const onMsg = (ev) => {
        const m = JSON.parse(ev.data);
        if (m.id === my) {
          ws.removeEventListener("message", onMsg);
          ok(m.result ?? null);
        }
      };
      ws.addEventListener("message", onMsg);
      ws.send(JSON.stringify({ id: my, method, params }));
    });
    const seen = new Set();
    for (const t of targets.filter((x) => x.type === "page")) {
      const w = await call("Browser.getWindowForTarget", { targetId: t.id });
      if (!w || seen.has(w.windowId)) continue;
      seen.add(w.windowId);
      await call("Browser.setWindowBounds", { windowId: w.windowId, bounds: { windowState: "normal" } });
      await call("Browser.setWindowBounds", { windowId: w.windowId, bounds: { left: -32000, top: 0 } });
    }
    ws.close();
    log("  edge windows moved offscreen", seen.size);
  } catch (e) {
    log("  edge offscreen move skipped", String(e).slice(0, 120));
  }
}
