import {
  ALLOWED_COPILOT_HOSTS,
  sameCopilotSurface,
  type Settings,
} from "@hub/contracts";
import { Fault } from "../db/store";
import { setTimeout as delay } from "node:timers/promises";
import { isAbsolute, join, resolve, win32 } from "node:path";

export function profileDir(): string {
  const override = (process.env.COPILOT_HUB_EDGE_PROFILE_DIR ?? "").trim();
  if (override && isAbsolute(override) && !/^\\[^\\]/.test(override)) {
    return resolve(override);
  }
  const localAppData = process.env.LOCALAPPDATA ?? "";
  return join(localAppData, "copilot-hub", "edge-profile");
}

export function ownsProfile(args: unknown, dir: string, port: number): boolean {
  if (!Array.isArray(args) || !args.every((v): v is string => typeof v === "string")) {
    return false;
  }
  const flag = (name: string): string => {
    const values = args.filter((v) => v.startsWith(name + "="));
    return values.length === 1 ? values[0].slice(name.length + 1) : "";
  };
  return (
    win32.normalize(flag("--user-data-dir")).toLowerCase() ===
      win32.normalize(dir).toLowerCase() &&
    flag("--remote-debugging-port") === String(port) &&
    flag("--remote-debugging-address") === "127.0.0.1"
  );
}

export interface Target {
  id?: string;
  type: string;
  url: string;
  title?: string;
  webSocketDebuggerUrl: string;
}

interface CdpMessage {
  id?: number;
  method?: string;
  params?: Record<string, unknown>;
  result?: Record<string, unknown>;
  error?: { code?: number; message?: string };
}

type EventHandler = (params: Record<string, unknown>) => void;

/** ハブ自身が生成したターゲット ID を追跡する共有セット（DUPLICATE_TABS 除外用） */
const managedTargets = new Set<string>();

export function registerManagedTarget(targetId: string): void {
  if (targetId) managedTargets.add(targetId);
}

export function unregisterManagedTarget(targetId: string): void {
  managedTargets.delete(targetId);
}

export function isManagedTarget(targetId: string | undefined): boolean {
  return Boolean(targetId && managedTargets.has(targetId));
}

export function listManagedTargets(): string[] {
  return Array.from(managedTargets);
}

function isCopilotUrl(url: string): boolean {
  try {
    const u = new URL(url);
    return (ALLOWED_COPILOT_HOSTS as readonly string[]).includes(u.hostname);
  } catch {
    return false;
  }
}

function getCauseCode(error: unknown): string | undefined {
  if (typeof error !== "object" || error == null) return undefined;
  const cause = (error as { cause?: unknown }).cause;
  if (typeof cause !== "object" || cause == null) return undefined;
  const code = (cause as { code?: unknown }).code;
  return typeof code === "string" ? code : undefined;
}

export class CDP {
  pending = new Map<
    number,
    { ok: (v: Record<string, unknown>) => void; bad: (e: Error) => void }
  >();
  private eventListeners = new Map<string, Set<EventHandler>>();
  seq = 0;

  constructor(private ws: WebSocket) {
    ws.onmessage = (e) => {
      let msg: CdpMessage;
      try {
        msg = JSON.parse(String(e.data)) as CdpMessage;
      } catch {
        return;
      }
      if (typeof msg.id === "number") {
        const p = this.pending.get(msg.id);
        if (!p) return;
        this.pending.delete(msg.id);
        if (msg.error) {
          p.bad(new Error(msg.error.message ? `CDP_COMMAND_FAILED: ${msg.error.message}` : "CDP_COMMAND_FAILED"));
        } else {
          p.ok(msg.result ?? {});
        }
        return;
      }
      if (typeof msg.method === "string") {
        const listeners = this.eventListeners.get(msg.method);
        if (listeners) {
          const params = msg.params ?? {};
          for (const listener of listeners) {
            try {
              listener(params);
            } catch {
              // ignore listener errors
            }
          }
        }
      }
    };
    ws.onclose = () => {
      for (const p of this.pending.values()) {
        p.bad(new Error("CDP_DISCONNECTED"));
      }
      this.pending.clear();
    };
  }

  onEvent(method: string, handler: EventHandler): () => void {
    let set = this.eventListeners.get(method);
    if (!set) {
      set = new Set();
      this.eventListeners.set(method, set);
    }
    set.add(handler);
    return () => {
      set?.delete(handler);
      if (set && set.size === 0) {
        this.eventListeners.delete(method);
      }
    };
  }

  static async verifyBrowser(s: Settings): Promise<CDP> {
    const base = "127.0.0.1:" + String(s.cdpPort);
    let browser: CDP | undefined;
    try {
      const version = await fetch("http://" + base + "/json/version", {
        redirect: "error",
        signal: AbortSignal.timeout(3000),
      });
      if (!version.ok) throw new Fault("CDP_PROFILE_MISMATCH");
      const info = (await version.json()) as { webSocketDebuggerUrl?: unknown };
      if (typeof info.webSocketDebuggerUrl !== "string") {
        throw new Fault("CDP_PROFILE_MISMATCH");
      }
      browser = await this.socket(info.webSocketDebuggerUrl, base, "browser");
      const result = await browser.command<{ arguments?: unknown }>(
        "Browser.getBrowserCommandLine",
      );
      if (!ownsProfile(result.arguments, profileDir(), s.cdpPort)) {
        throw new Fault("CDP_PROFILE_MISMATCH");
      }
      return browser;
    } catch (error) {
      browser?.close();
      if (error instanceof Fault) throw error;
      if (getCauseCode(error) === "ECONNREFUSED") {
        throw Object.assign(new Fault("CDP_OFFLINE", 503), {
          cause: (error as { cause?: unknown }).cause,
        });
      }
      throw new Fault("CDP_PROFILE_MISMATCH");
    }
  }

  static async connectBrowser(s: Settings): Promise<CDP> {
    return this.verifyBrowser(s);
  }

  static async targets(s: Settings): Promise<Target[]> {
    const browser = await this.verifyBrowser(s);
    browser.close();
    const response = await fetch(
      "http://127.0.0.1:" + String(s.cdpPort) + "/json/list",
      {
        redirect: "error",
        signal: AbortSignal.timeout(3000),
      },
    );
    if (!response.ok) throw new Fault("CDP_OFFLINE");
    return (await response.json()) as Target[];
  }

  static matches(list: Target[], url: string): Target[] {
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

  /**
   * Copilot 用タブ照合：/chat → /home や m365 ↔ copilot.cloud リダイレクト後も含めて
   * 同一 Copilot 面の画面を一致させる。
   * ハブ管理下のワーカーターゲットは除外オプションで切り離す。
   */
  static matchesCopilot(
    list: Target[],
    copilotUrl: string,
    options: { excludeManaged?: boolean; homePathRegex?: string } = {},
  ): Target[] {
    const target = new URL(copilotUrl);
    const path = target.pathname.replace(/\/$/, "");
    const homeRe = new RegExp(options.homePathRegex ?? "^/(home|chat)/?$", "i");
    return list.filter((t) => {
      if (t.type !== "page") return false;
      if (options.excludeManaged && isManagedTarget(t.id)) return false;
      if (!sameCopilotSurface(t.url, copilotUrl)) return false;
      try {
        const u = new URL(t.url);
        return (
          u.pathname === path ||
          u.pathname.startsWith(path + "/") ||
          homeRe.test(u.pathname) ||
          /\/conversation\//i.test(u.pathname)
        );
      } catch {
        return false;
      }
    });
  }

  static async connect(s: Settings, url: string): Promise<CDP> {
    const copilot = Boolean(url) && isCopilotUrl(url);
    const needsAccount = !copilot || s.accountKind !== "personal";
    if (!url || (needsAccount && !s.account.trim())) {
      throw new Fault("SETUP_REQUIRED");
    }
    const base = "127.0.0.1:" + String(s.cdpPort);
    const allTargets = await this.targets(s);
    const matches = copilot
      ? this.matchesCopilot(allTargets, url, { excludeManaged: true })
      : this.matches(allTargets, url);
    if (matches.length > 1) throw new Fault("DUPLICATE_TABS");
    if (matches.length !== 1) throw new Fault("TARGET_MISMATCH");
    return this.socket(matches[0].webSocketDebuggerUrl, base, "page");
  }

  static async connectTarget(s: Settings, target: Target): Promise<CDP> {
    const base = "127.0.0.1:" + String(s.cdpPort);
    return this.socket(target.webSocketDebuggerUrl, base, "page");
  }

  static async closeTarget(
    s: Settings,
    targetId: string,
    browser?: CDP,
  ): Promise<boolean> {
    let ownBrowser: CDP | undefined;
    try {
      const conn = browser ?? (ownBrowser = await this.connectBrowser(s));
      const res = await conn.command<{ success?: boolean }>(
        "Target.closeTarget",
        { targetId },
        5000,
      );
      if (res.success) return true;
    } catch {
      // fall through to HTTP /json/close fallback
    } finally {
      ownBrowser?.close();
    }
    try {
      const list = await this.targets(s);
      if (!list.some((t) => t.id === targetId)) return true;
      const resp = await fetch(
        `http://127.0.0.1:${s.cdpPort}/json/close/${encodeURIComponent(targetId)}`,
        { redirect: "error", signal: AbortSignal.timeout(3000) },
      );
      return resp.ok;
    } catch {
      return false;
    }
  }

  private static async socket(
    raw: string,
    base: string,
    kind: "page" | "browser",
  ): Promise<CDP> {
    const socket = new URL(raw);
    if (
      socket.protocol !== "ws:" ||
      socket.host !== base ||
      socket.username ||
      socket.password ||
      socket.search ||
      socket.hash ||
      !new RegExp("^/devtools/" + kind + "/[a-zA-Z0-9_-]+$").test(
        socket.pathname,
      )
    ) {
      throw new Fault("TARGET_MISMATCH");
    }
    const ws = new WebSocket(socket);
    try {
      await Promise.race([
        new Promise<void>((ok, bad) => {
          ws.onopen = () => ok();
          ws.onerror = () => bad(new Error("CDP_OFFLINE"));
        }),
        delay(5000, undefined, { ref: false }).then(() => {
          throw new Error("CDP_TIMEOUT");
        }),
      ]);
      return new CDP(ws);
    } catch (e) {
      ws.close();
      throw e;
    }
  }

  close(): void {
    this.eventListeners.clear();
    this.ws.close();
  }

  async command<T = Record<string, unknown>>(
    method: string,
    params: object = {},
    timeoutMs = 15000,
  ): Promise<T> {
    const id = ++this.seq;
    try {
      return (await new Promise<Record<string, unknown>>((ok, bad) => {
        const t = setTimeout(() => bad(new Error("CDP_TIMEOUT")), timeoutMs);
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
      })) as T;
    } finally {
      this.pending.delete(id);
    }
  }

  private wrapFunction(fn: (...args: never[]) => unknown): string {
    const src = fn.toString();
    if (src.includes("__name(")) {
      return `function(...__a){var __name=function(f){return f};return (${src}).apply(this,__a)}`;
    }
    return src;
  }

  async call<T>(
    fn: (...args: never[]) => T | Promise<T>,
    ...args: unknown[]
  ): Promise<T> {
    const win = await this.command<{ result?: { objectId?: string } }>(
      "Runtime.evaluate",
      {
        expression: "window",
        objectGroup: "hub",
      },
    );
    const objectId = win.result?.objectId;
    if (!objectId) throw new Fault("PAGE_OPERATION_FAILED");
    try {
      const r = await this.command<{
        exceptionDetails?: unknown;
        result?: { value?: T };
      }>("Runtime.callFunctionOn", {
        objectId,
        functionDeclaration: this.wrapFunction(fn),
        arguments: args.map((value) => ({ value })),
        returnByValue: true,
        awaitPromise: true,
        userGesture: true,
      });
      if (r.exceptionDetails) throw new Fault("PAGE_OPERATION_FAILED");
      return r.result?.value as T;
    } finally {
      try {
        await this.command("Runtime.releaseObjectGroup", {
          objectGroup: "hub",
        });
      } catch {
        // ignore release error
      }
    }
  }

  async callObject(
    fn: (...args: never[]) => unknown,
    ...args: unknown[]
  ): Promise<string | undefined> {
    const win = await this.command<{ result?: { objectId?: string } }>(
      "Runtime.evaluate",
      {
        expression: "window",
        objectGroup: "hub-obj",
      },
    );
    const objectId = win.result?.objectId;
    if (!objectId) throw new Fault("PAGE_OPERATION_FAILED");
    const r = await this.command<{
      exceptionDetails?: unknown;
      result?: { objectId?: string };
    }>("Runtime.callFunctionOn", {
      objectId,
      functionDeclaration: this.wrapFunction(fn),
      arguments: args.map((value) => ({ value })),
      returnByValue: false,
      awaitPromise: false,
      userGesture: true,
    });
    if (r.exceptionDetails) throw new Fault("PAGE_OPERATION_FAILED");
    return r.result?.objectId;
  }
}
