import type { Settings } from "@hub/contracts";
import { Fault } from "../db/store";
import { setTimeout as delay } from "node:timers/promises";
import { join, win32 } from "node:path";

export function profileDir() {
  return join(process.env.LOCALAPPDATA!, "copilot-hub", "edge-profile");
}

export function ownsProfile(args: unknown, dir: string, port: number) {
  if (!Array.isArray(args) || !args.every((v) => typeof v === "string")) return false;
  const flag = (name: string) => {
    const values = args.filter((v: string) => v.startsWith(name + "="));
    return values.length === 1 ? values[0].slice(name.length + 1) : "";
  };
  return win32.normalize(flag("--user-data-dir")).toLowerCase() === win32.normalize(dir).toLowerCase() &&
    flag("--remote-debugging-port") === String(port) &&
    flag("--remote-debugging-address") === "127.0.0.1";
}
interface Target {
  type: string;
  url: string;
  webSocketDebuggerUrl: string;
}
export class CDP {
  pending = new Map<
    number,
    { ok: (v: any) => void; bad: (e: Error) => void }
  >();
  seq = 0;
  constructor(private ws: WebSocket) {
    ws.onmessage = (e) => {
      const msg = JSON.parse(String(e.data));
      const p = this.pending.get(msg.id);
      if (!p) return;
      this.pending.delete(msg.id);
      msg.error ? p.bad(new Error("CDP_COMMAND_FAILED")) : p.ok(msg.result);
    };
    ws.onclose = () => {
      for (const p of this.pending.values())
        p.bad(new Error("CDP_DISCONNECTED"));
      this.pending.clear();
    };
  }
  static async targets(s: Settings): Promise<Target[]> {
    const base = "127.0.0.1:" + s.cdpPort;
    let browser: CDP | undefined;
    try {
      const version = await fetch("http://" + base + "/json/version", {
        redirect: "error", signal: AbortSignal.timeout(3000),
      });
      if (!version.ok) throw new Fault("CDP_PROFILE_MISMATCH");
      const info = await version.json();
      browser = await this.socket(info.webSocketDebuggerUrl, base, "browser");
      const result = await browser.command("Browser.getBrowserCommandLine");
      if (!ownsProfile(result.arguments, profileDir(), s.cdpPort))
        throw new Fault("CDP_PROFILE_MISMATCH");
    } catch (error) {
      const cause = (error as { cause?: NodeJS.ErrnoException })?.cause;
      if (cause?.code === "ECONNREFUSED")
        throw Object.assign(new Fault("CDP_OFFLINE", 503), { cause });
      throw new Fault("CDP_PROFILE_MISMATCH");
    } finally {
      browser?.close();
    }
    const response = await fetch(
      "http://127.0.0.1:" + s.cdpPort + "/json/list",
      {
        redirect: "error",
        signal: AbortSignal.timeout(3000),
      },
    );
    if (!response.ok) throw new Fault("CDP_OFFLINE");
    return response.json();
  }
  static matches(list: Target[], url: string) {
    const target = new URL(url);
    const path = target.pathname.replace(/\/$/, "");
    return list.filter((t) => {
      if (t.type !== "page") return false;
      try {
        const u = new URL(t.url);
        return (
          u.origin === target.origin &&
          (u.pathname === path || u.pathname.startsWith(path + "/"))
        );
      } catch {
        return false;
      }
    });
  }
  static async connect(s: Settings, url: string) {
    if (!url || !s.account.trim()) throw new Fault("SETUP_REQUIRED");
    const base = "127.0.0.1:" + s.cdpPort;
    const matches = this.matches(await this.targets(s), url);
    if (matches.length > 1) throw new Fault("DUPLICATE_TABS");
    if (matches.length !== 1) throw new Fault("TARGET_MISMATCH");
    return this.socket(matches[0].webSocketDebuggerUrl, base, "page");
  }
  private static async socket(raw: string, base: string, kind: "page" | "browser") {
    const socket = new URL(raw);
    if (socket.protocol !== "ws:" || socket.host !== base || socket.username || socket.password ||
      socket.search || socket.hash || !new RegExp("^/devtools/" + kind + "/[a-zA-Z0-9_-]+$").test(socket.pathname))
      throw new Fault("TARGET_MISMATCH");
    const ws = new WebSocket(socket);
    try {
      await Promise.race([
        new Promise<void>((ok, bad) => {
          ws.onopen = () => ok();
          ws.onerror = () => bad(new Error("CDP_OFFLINE"));
        }),
        delay(5000, undefined, { ref: false }).then(() => {
          throw Error("CDP_TIMEOUT");
        }),
      ]);
      return new CDP(ws);
    } catch (e) {
      ws.close();
      throw e;
    }
  }
  close() {
    this.ws.close();
  }
  async command(method: string, params: object = {}) {
    const id = ++this.seq;
    try {
      return await new Promise<any>((ok, bad) => {
        const t = setTimeout(() => bad(Error("CDP_TIMEOUT")), 15000);
        this.pending.set(id, {
          ok: (v) => {
            clearTimeout(t);
            ok(v);
          },
          bad: (e) => {
            clearTimeout(t);
            bad(e);
          },
        });
        this.ws.send(JSON.stringify({ id, method, params }));
      });
    } finally {
      this.pending.delete(id);
    }
  }
  async call<T>(fn: Function, ...args: unknown[]): Promise<T> {
    const win = await this.command("Runtime.evaluate", {
      expression: "window",
      objectGroup: "hub",
    });
    try {
      const r = await this.command("Runtime.callFunctionOn", {
        objectId: win.result.objectId,
        functionDeclaration: fn.toString(),
        arguments: args.map((value) => ({ value })),
        returnByValue: true,
        awaitPromise: true,
      });
      if (r.exceptionDetails) throw new Fault("PAGE_OPERATION_FAILED");
      return r.result.value as T;
    } finally {
      await this.command("Runtime.releaseObjectGroup", { objectGroup: "hub" });
    }
  }
}
