import {
  sameCopilotSurface,
  type ModelKey,
  type Settings,
} from "@hub/contracts";
import type {
  CopilotDriver,
  CopilotSession,
  DriverStatus,
  SessionKind,
} from "../ports";
import { Fault } from "../db/store";
import {
  CDP,
  registerManagedTarget,
  unregisterManagedTarget,
  type Target,
} from "./client";
import {
  loadModelsConfig,
  loadSelectorsConfig,
  type ModelsConfig,
  type SelectorsConfig,
} from "./config";
import {
  CopilotTurnSession,
  isDocumentLoading,
  isUnloadedTabUrl,
  readScreenState,
} from "./copilot";
import { domReadWorkArea } from "./dom";
import { DEFAULT_WORK_AREA, layoutWindows, type WorkArea } from "./layout";
import { ModelExhaustionTracker } from "./models";
import {
  createRealBrowserTransport,
  systemClock,
  type BrowserTransport,
  type Clock,
  type PageTransport,
} from "./transport";

export interface CopilotDriverDeps {
  settings: () => Settings;
  configDir: string;
  onStatus?: (s: DriverStatus) => void;
  /** 以下はテスト用 DI（省略時は実 CDP・実時計・実ファイルサイズ参照） */
  transport?: BrowserTransport;
  clock?: Clock;
  selectors?: SelectorsConfig;
  modelsConfig?: ModelsConfig;
  fileSizeBytes?: (path: string) => number;
}

/**
 * 全セッション共通で minSendIntervalMs を守るシリアル予約キュー。
 * 並列ワーカーが同時に送信段階へ達しても、必ず minSendIntervalMs 以上間隔を空ける。
 */
class SendIntervalGate {
  private lastSendAt = -Infinity;
  private chain: Promise<void> = Promise.resolve();

  constructor(
    private readonly clock: Clock,
    private readonly minIntervalMs: () => number,
  ) {}

  run<T>(fn: () => Promise<T>): Promise<T> {
    const task = this.chain.then(async () => {
      const interval = Math.max(0, this.minIntervalMs());
      const waitMs = this.lastSendAt + interval - this.clock.now();
      if (waitMs > 0) {
        await this.clock.sleep(waitMs);
      }
      try {
        return await fn();
      } finally {
        this.lastSendAt = this.clock.now();
      }
    });
    this.chain = task.then(
      () => undefined,
      () => undefined,
    );
    return task;
  }
}

export function createCopilotDriver(deps: CopilotDriverDeps): CopilotDriver {
  const transport = deps.transport ?? createRealBrowserTransport();
  const clock = deps.clock ?? systemClock;
  const selectors = deps.selectors ?? loadSelectorsConfig(deps.configDir);
  const modelsConfig = deps.modelsConfig ?? loadModelsConfig(deps.configDir);
  const tracker = new ModelExhaustionTracker();
  const sendGate = new SendIntervalGate(clock, () => selectors.minSendIntervalMs);

  let orchestratorTargetId: string | null = null;
  const workerTargets = new Map<string, { page?: PageTransport }>();
  let lastStatusKey = "";
  let statusSeq = 0;

  const emitStatus = (s: DriverStatus, seq: number): DriverStatus => {
    if (seq !== statusSeq) return s;
    const key = `${s.state}|${s.target}|${s.detail ?? ""}|${s.openWorkers ?? 0}`;
    if (key !== lastStatusKey) {
      lastStatusKey = key;
      deps.onStatus?.(s);
    }
    return s;
  };

  const findTargetById = async (
    settings: Settings,
    targetId: string,
    maxPolls = 40,
  ): Promise<Target> => {
    for (let i = 0; i < maxPolls; i++) {
      const targets = await transport.listTargets(settings);
      const hit = targets.find((t) => t.id === targetId);
      if (hit) return hit;
      if (i < maxPolls - 1) await clock.sleep(250);
    }
    throw new Fault("CDP_OFFLINE");
  };

  const readWorkArea = async (settings: Settings): Promise<WorkArea> => {
    try {
      const targets = await transport.listTargets(settings);
      const copilotTabs = CDP.matchesCopilot(targets, settings.copilotUrl, {
        homePathRegex: selectors.newChatPathRegex,
      });
      const sample = copilotTabs[0] ?? targets.find((t) => t.type === "page");
      if (!sample) return DEFAULT_WORK_AREA;
      const page = await transport.connectTarget(settings, sample);
      try {
        return await page.call<WorkArea>(domReadWorkArea);
      } finally {
        page.close();
      }
    } catch {
      return DEFAULT_WORK_AREA;
    }
  };

  const closeWorkerTarget = async (
    settings: Settings,
    targetId: string,
  ): Promise<boolean> => {
    const entry = workerTargets.get(targetId);
    if (entry?.page) {
      try {
        entry.page.close();
      } catch {
        // ignore
      }
    }
    workerTargets.delete(targetId);
    unregisterManagedTarget(targetId);
    try {
      return await transport.closeTarget(settings, targetId);
    } catch {
      return false;
    }
  };

  const status = async (): Promise<DriverStatus> => {
    const settings = deps.settings();
    const seq = ++statusSeq;
    const emit = (s: DriverStatus): DriverStatus => emitStatus(s, seq);
    const openWorkers = workerTargets.size;

    let targets: Target[];
    try {
      targets = await transport.listTargets(settings);
    } catch (err) {
      if (err instanceof Fault && err.code === "CDP_PROFILE_MISMATCH") {
        return emit({
          state: "profile_mismatch",
          target: "",
          openWorkers,
        });
      }
      return emit({
        state: "offline",
        target: "",
        openWorkers,
      });
    }

    if (settings.accountKind !== "personal" && !settings.account.trim()) {
      return emit({
        state: "error",
        target: settings.copilotUrl,
        detail: "SETUP_REQUIRED",
        openWorkers,
      });
    }

    const candidates = CDP.matchesCopilot(targets, settings.copilotUrl, {
      excludeManaged: true,
      homePathRegex: selectors.newChatPathRegex,
    });
    const orchTarget =
      candidates[0] ??
      (orchestratorTargetId
        ? targets.find((t) => t.id === orchestratorTargetId)
        : undefined);

    if (!orchTarget) {
      return emit({
        state: "connecting",
        target: settings.copilotUrl,
        detail: "NO_COPILOT_TAB",
        openWorkers,
      });
    }

    let page: PageTransport | undefined;
    try {
      page = await transport.connectTarget(settings, orchTarget);
      const st = await readScreenState(page, settings, selectors);
      const targetUrl = st.url || orchTarget.url;
      if (isUnloadedTabUrl(targetUrl)) {
        return emit({
          state: "connecting",
          target: targetUrl,
          openWorkers,
        });
      }
      if (st.signinRequired && !st.inputVisible) {
        return emit({
          state: "signin_required",
          target: targetUrl,
          openWorkers,
        });
      }
      if (!sameCopilotSurface(targetUrl, settings.copilotUrl)) {
        return emit({
          state: "connecting",
          target: targetUrl,
          openWorkers,
        });
      }
      if (
        st.ready &&
        (st.accountStatus === "ok" || st.accountStatus === "skip") &&
        st.workModeOk &&
        !st.workModeAmbiguous
      ) {
        return emit({
          state: openWorkers > 0 ? "busy" : "ready",
          target: targetUrl,
          openWorkers,
        });
      }
      if (isDocumentLoading(st)) {
        return emit({
          state: "connecting",
          target: targetUrl,
          openWorkers,
        });
      }
      if (st.accountStatus === "mismatch") {
        return emit({
          state: "account_mismatch",
          target: targetUrl,
          openWorkers,
        });
      }
      if (!st.workModeOk) {
        return emit({
          state: "work_mode_required",
          target: targetUrl,
          openWorkers,
        });
      }
      return emit({
        state: "connecting",
        target: targetUrl,
        openWorkers,
      });
    } catch {
      return emit({
        state: "offline",
        target: orchTarget.url,
        openWorkers,
      });
    } finally {
      page?.close();
    }
  };

  const open = async (
    kind: SessionKind,
    slot: number,
    total: number,
  ): Promise<CopilotSession> => {
    const settings = deps.settings();

    if (kind === "orchestrator") {
      const targets = await transport.listTargets(settings);
      // 既存のハブ管理外 Copilot タブ（または前回作成したオーケストレータータブ）を優先
      const unmanaged = CDP.matchesCopilot(targets, settings.copilotUrl, {
        excludeManaged: true,
        homePathRegex: selectors.newChatPathRegex,
      });
      if (unmanaged.length > 1) {
        throw new Fault("DUPLICATE_TABS");
      }

      let target: Target | undefined = unmanaged[0];
      if (!target && orchestratorTargetId) {
        target = targets.find((t) => t.id === orchestratorTargetId);
      }
      if (!target) {
        const createdId = await transport.createTarget(settings, {
          url: settings.copilotUrl,
        });
        orchestratorTargetId = createdId;
        registerManagedTarget(createdId);
        target = await findTargetById(settings, createdId);
      }

      const page = await transport.connectTarget(settings, target);
      try {
        await page.command("Emulation.setFocusEmulationEnabled", { enabled: true });
      } catch {
        // best effort
      }

      return new CopilotTurnSession({
        kind: "orchestrator",
        page,
        settings: deps.settings,
        selectors,
        modelsConfig,
        tracker,
        clock,
        runWithSendGate: <T>(fn: () => Promise<T>) => sendGate.run(fn),
        fileSizeBytes: deps.fileSizeBytes,
        onClose: async () => {
          page.close();
          await Promise.resolve();
        },
      });
    }

    // kind === "worker"：専用 Edge 別ウィンドウをタイル配置で開く
    const workArea = await readWorkArea(settings);
    const tileCount = Math.max(1, total);
    const tiles = layoutWindows(tileCount, workArea);
    const bounds = tiles[Math.abs(slot) % tiles.length] ?? tiles[0];

    const targetId = await transport.createTarget(settings, {
      url: settings.copilotUrl,
      newWindow: true,
    });
    workerTargets.set(targetId, {});
    registerManagedTarget(targetId);

    try {
      try {
        const windowId = await transport.getWindowForTarget(settings, targetId);
        await transport.setWindowBounds(settings, windowId, {
          ...bounds,
          windowState: "normal",
        });
      } catch {
        // bounds 設定失敗でもターゲット自体は有効なため継続
      }

      const target = await findTargetById(settings, targetId);
      const page = await transport.connectTarget(settings, target);
      workerTargets.set(targetId, { page });

      try {
        await page.command("Emulation.setFocusEmulationEnabled", { enabled: true });
      } catch {
        // best effort
      }

      return new CopilotTurnSession({
        kind: "worker",
        page,
        settings: deps.settings,
        selectors,
        modelsConfig,
        tracker,
        clock,
        runWithSendGate: <T>(fn: () => Promise<T>) => sendGate.run(fn),
        fileSizeBytes: deps.fileSizeBytes,
        onClose: async () => {
          await closeWorkerTarget(deps.settings(), targetId);
        },
      });
    } catch (err) {
      await closeWorkerTarget(settings, targetId);
      throw err;
    }
  };

  const exhausted = (): ModelKey[] => tracker.exhausted();

  const closeAllWorkers = async (): Promise<number> => {
    const settings = deps.settings();
    const ids = Array.from(workerTargets.keys());
    let closed = 0;
    for (const id of ids) {
      if (await closeWorkerTarget(settings, id)) {
        closed++;
      }
    }
    return closed;
  };

  return {
    status,
    open,
    exhausted,
    closeAllWorkers,
  };
}
