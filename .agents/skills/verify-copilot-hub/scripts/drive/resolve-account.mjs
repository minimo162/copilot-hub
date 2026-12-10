// 02-Doctor（Live）の職場アカウント自動解決・方法 B。Global\HomeM365CopilotVerifyLock 保持下で 02-Doctor.ps1 から呼ぶ。
// 専用 Edge（KMSI プロファイル）を画面外で一瞬開き、自宅 SharePoint の /sites/verify-sandbox で currentuser を Read-only で取得し、
// CDP Browser.close で正常終了させる。結果は標準出力の JSON 1 行（{"account": "..."}）だけで返し、ファイル・ログには書かない。
// 使い方: node resolve-account.mjs <EdgeProfileDir> <SandboxSiteUrl>
import { spawn } from "node:child_process";
import { existsSync, readFileSync, statSync } from "node:fs";
import { join } from "node:path";

const [profile, siteUrl] = process.argv.slice(2);
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const out = (o) => process.stdout.write(JSON.stringify(o) + "\n");

function edgePath() {
  const bases = [process.env["ProgramFiles(x86)"], process.env.ProgramFiles, process.env.LOCALAPPDATA].filter(Boolean);
  return bases.map((b) => join(b, "Microsoft", "Edge", "Application", "msedge.exe")).find(existsSync);
}

function connect(url) {
  return new Promise((ok, ng) => {
    const ws = new WebSocket(url);
    let id = 0;
    const pending = new Map();
    ws.onmessage = (ev) => {
      const m = JSON.parse(ev.data);
      if (m.id && pending.has(m.id)) {
        pending.get(m.id)(m);
        pending.delete(m.id);
      }
    };
    ws.onopen = () => ok({
      call: (method, params = {}) => new Promise((res, rej) => {
        const my = ++id;
        pending.set(my, (m) => (m.error ? rej(new Error(`${method} rejected`)) : res(m.result)));
        ws.send(JSON.stringify({ id: my, method, params }));
      }),
      close: () => ws.close(),
    });
    ws.onerror = () => ng(new Error("DevTools connect failed"));
  });
}

async function main() {
  const site = new URL(siteUrl);
  if (site.protocol !== "https:" || !/^\/sites\/verify-sandbox(\/|$)/.test(site.pathname) || !/^[a-z0-9-]+\.sharepoint\.com$/i.test(site.hostname)) {
    out({ error: "sandbox url invalid" });
    return 10;
  }
  const exe = edgePath();
  if (!exe) {
    out({ error: "msedge missing" });
    return 10;
  }
  const portFile = join(profile, "DevToolsActivePort");
  const launched = Date.now();
  const edge = spawn(exe, [
    `--user-data-dir=${profile}`, "--remote-debugging-port=0", "--remote-debugging-address=127.0.0.1",
    "--window-position=-32000,0", "--no-first-run", "--no-default-browser-check", "--disable-session-crashed-bubble", "about:blank",
  ], { stdio: "ignore", windowsHide: true });
  let exited = false;
  edge.on("exit", () => { exited = true; });
  let browser = null;
  let page = null;
  try {
    let port = 0;
    let path = "";
    for (let i = 0; i < 150 && !port; i++) {
      await sleep(200);
      try {
        if (statSync(portFile).mtimeMs + 1000 < launched) continue;
        const [p, wsPath] = readFileSync(portFile, "utf8").split(/\r?\n/);
        if (Number(p) > 0 && /^\/devtools\/browser\/[a-f0-9-]+$/.test(wsPath)) {
          port = Number(p);
          path = wsPath;
        }
      } catch {
        /* まだ書かれていない */
      }
    }
    if (!port) throw new Error("DevTools did not start");
    browser = await connect(`ws://127.0.0.1:${port}${path}`);
    const list = await (await fetch(`http://127.0.0.1:${port}/json/list`)).json();
    const tab = list.find((t) => t.type === "page");
    if (!tab) throw new Error("no page target");
    page = await connect(tab.webSocketDebuggerUrl);
    // 同一オリジンにしてから fetch する（Cookie 認証の REST を Read-only で読むだけ）
    await page.call("Page.navigate", { url: `${site.origin}/sites/verify-sandbox/_api/web?$select=Title` });
    let account = "";
    for (let i = 0; i < 60 && !account; i++) {
      await sleep(500);
      const r = await page.call("Runtime.evaluate", {
        awaitPromise: true,
        returnByValue: true,
        expression: `(async () => {
          if (location.hostname !== ${JSON.stringify(site.hostname)} || document.readyState !== "complete") return { wait: true, login: /login\\.(microsoftonline|live)\\.com$/.test(location.hostname) };
          const res = await fetch("/sites/verify-sandbox/_api/web/currentuser?$select=Email,UserPrincipalName", { headers: { Accept: "application/json;odata=nometadata" }, redirect: "manual" });
          if (!res.ok) return { status: res.status };
          const d = await res.json();
          return { account: d.Email || d.UserPrincipalName || "" };
        })()`,
      });
      const v = r?.result?.value || {};
      if (v.login) throw new Error("interactive sign-in required");
      if (v.status) throw new Error(`currentuser HTTP ${v.status}`);
      if (v.account) account = v.account;
    }
    if (!account) throw new Error("currentuser not resolved");
    out({ account });
    return 0;
  } catch (e) {
    out({ error: String(e && e.message ? e.message : e).replace(/[A-Za-z0-9._%+-]+@[A-Za-z0-9.-]+/g, "<masked-account>") });
    return 10;
  } finally {
    if (page) page.close();
    if (browser) {
      try {
        await Promise.race([browser.call("Browser.close"), sleep(3000)]);
      } catch {
        /* 閉じる途中で切断される */
      }
      browser.close();
    }
    for (let i = 0; i < 40 && !exited; i++) await sleep(250);
    if (!exited) {
      try { edge.kill(); } catch { /* 既に終了 */ }
    }
  }
}

process.exitCode = await main();
