import { setTimeout as delay } from "node:timers/promises";
import type { Settings } from "@hub/contracts";
import { CDP, type Target } from "./client";
import type { WindowBounds } from "./layout";

/** テスト時に仮想時計を注入できるインターフェース */
export interface Clock {
  now(): number;
  sleep(ms: number): Promise<void>;
}

export const systemClock: Clock = {
  now: () => Date.now(),
  sleep: async (ms: number) => {
    if (ms > 0) await delay(ms);
  },
};

/** 1 ページターゲットとの CDP 通信ポート */
export interface PageTransport {
  readonly targetId: string;
  call<T>(fn: (...args: never[]) => T | Promise<T>, ...args: unknown[]): Promise<T>;
  callObject(fn: (...args: never[]) => unknown, ...args: unknown[]): Promise<string | undefined>;
  command<T = Record<string, unknown>>(
    method: string,
    params?: object,
    timeoutMs?: number,
  ): Promise<T>;
  onEvent(
    method: string,
    handler: (params: Record<string, unknown>) => void,
  ): () => void;
  close(): void;
}

/** ブラウザレベルの CDP ターゲット・ウィンドウ操作ポート */
export interface BrowserTransport {
  listTargets(settings: Settings): Promise<Target[]>;
  connectTarget(settings: Settings, target: Target): Promise<PageTransport>;
  createTarget(
    settings: Settings,
    params: { url: string; newWindow?: boolean; background?: boolean },
  ): Promise<string>;
  getWindowForTarget(settings: Settings, targetId: string): Promise<number>;
  setWindowBounds(
    settings: Settings,
    windowId: number,
    bounds: WindowBounds & { windowState?: "normal" | "minimized" | "maximized" },
  ): Promise<void>;
  closeTarget(settings: Settings, targetId: string): Promise<boolean>;
}

export function wrapCdpPage(cdp: CDP, targetId: string): PageTransport {
  return {
    targetId,
    call: <T>(fn: (...args: never[]) => T | Promise<T>, ...args: unknown[]) =>
      cdp.call<T>(fn, ...args),
    callObject: (fn: (...args: never[]) => unknown, ...args: unknown[]) =>
      cdp.callObject(fn, ...args),
    command: <T = Record<string, unknown>>(
      method: string,
      params?: object,
      timeoutMs?: number,
    ) => cdp.command<T>(method, params, timeoutMs),
    onEvent: (method, handler) => cdp.onEvent(method, handler),
    close: () => cdp.close(),
  };
}

export function createRealBrowserTransport(): BrowserTransport {
  return {
    async listTargets(settings) {
      return CDP.targets(settings);
    },
    async connectTarget(settings, target) {
      const cdp = await CDP.connectTarget(settings, target);
      return wrapCdpPage(cdp, target.id ?? target.webSocketDebuggerUrl);
    },
    async createTarget(settings, params) {
      const browser = await CDP.connectBrowser(settings);
      try {
        const res = await browser.command<{ targetId?: string }>(
          "Target.createTarget",
          params,
        );
        if (!res.targetId) throw new Error("Target.createTarget returned no targetId");
        return res.targetId;
      } finally {
        browser.close();
      }
    },
    async getWindowForTarget(settings, targetId) {
      const browser = await CDP.connectBrowser(settings);
      try {
        const res = await browser.command<{ windowId?: number }>(
          "Browser.getWindowForTarget",
          { targetId },
        );
        if (typeof res.windowId !== "number") {
          throw new Error("Browser.getWindowForTarget returned no windowId");
        }
        return res.windowId;
      } finally {
        browser.close();
      }
    },
    async setWindowBounds(settings, windowId, bounds) {
      const browser = await CDP.connectBrowser(settings);
      try {
        await browser.command("Browser.setWindowBounds", {
          windowId,
          bounds,
        });
      } finally {
        browser.close();
      }
    },
    async closeTarget(settings, targetId) {
      return CDP.closeTarget(settings, targetId);
    },
  };
}
