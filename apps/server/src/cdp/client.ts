import type { Settings } from "@hub/contracts";
import { Fault } from "../db/store";
import { setTimeout as delay } from "node:timers/promises";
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
    return list.filter((t) => {
      if (t.type !== "page") return false;
      try {
        const u = new URL(t.url);
        return (
          u.origin === target.origin &&
          (u.pathname === target.pathname ||
            u.pathname.startsWith(target.pathname.replace(/\/$/, "") + "/"))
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
    const socket = new URL(matches[0].webSocketDebuggerUrl);
    if (socket.protocol !== "ws:" || socket.host !== base)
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
