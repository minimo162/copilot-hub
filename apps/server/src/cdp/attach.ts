import { statSync } from "node:fs";
import { COPILOT_SURFACE_HOSTS, type Settings } from "@hub/contracts";
import type { StagedAttachment, TurnHooks } from "../ports";
import { Fault } from "../db/store";
import type { SelectorsConfig } from "./config";
import {
  domClearResidualAttachments,
  domClickAttachButton,
  domClickStop,
  domClickUploadMenu,
  domFindFileInput,
  domPerformanceNow,
  domReadAttachDiagnostic,
  domReadAttachOverflowCount,
  domReadAttachToolbarProbe,
  domReadAttachmentSnapshot,
  domTagUploadInput,
  domVerifyOrigin,
  type AttachDiagnosticResult,
  type AttachmentSnapshotResult,
} from "./dom";
import {
  attachmentNameMatch,
  attachmentSnapshotHasName,
  evaluateChipUploadState,
  findChipItem,
  isAttachFailToast,
} from "./text";
import type { Clock, PageTransport } from "./transport";

export const ATTACH_DEFAULTS = {
  chooserFallbackSec: 8,
  stallSec: 45,
  maxReloads: 2,
  chipWaitFloorSec: 15,
  attachWaitSec: 60,
  attachWaitSecPerMb: 20,
  chipPollMs: 250,
  chipDonePollMs: 500,
  menuWaitMs: 600,
  chooserWaitMs: 4000,
} as const;

interface AttachFileCtx {
  file: string;
  name: string;
  baseChips: number;
  priorNames: string[];
  priorNamedCount: number;
  baseToolbarItems: number;
  baseBusyUnnamed: number;
  baseMs: number | null;
  setError: string;
  priorSameNameCount: number;
  staleUnverified: boolean;
  uploadDone: boolean;
  doneBy: string;
  targetId: string;
}

export interface AttachFinalCheckState {
  key: string | null;
  sinceMs: number | null;
}

export interface AttachDeps {
  page: PageTransport;
  settings: Settings;
  selectors: SelectorsConfig;
  clock: Clock;
  hooks: Pick<TurnHooks, "note" | "cancelled">;
  onHardReset: () => Promise<void>;
  /** テスト用サイズ参照（未指定時は fs.statSync、存在しなければ 0） */
  fileSizeBytes?: (path: string) => number;
}

function defaultFileSizeBytes(path: string): number {
  try {
    return statSync(path).size;
  } catch {
    return 0;
  }
}

function extractSnapshotNames(snap: AttachmentSnapshotResult): string[] {
  const names: string[] = [];
  for (const it of snap.items) {
    const n = it.name || it.names.find(Boolean) || "";
    if (n) names.push(n);
  }
  return names;
}

async function assertTrustedOrigin(page: PageTransport, copilotUrl: string): Promise<void> {
  const res = await page.call<{ ok: boolean; origin: string }>(
    domVerifyOrigin,
    copilotUrl,
    [...COPILOT_SURFACE_HOSTS],
  );
  if (!res.ok) {
    throw new Fault("CONVERSATION_MISMATCH");
  }
}

async function readSnapshot(
  page: PageTransport,
  selectors: SelectorsConfig,
  expectedNames: string[] = [],
  includeHtml = false,
): Promise<AttachmentSnapshotResult> {
  return page.call<AttachmentSnapshotResult>(domReadAttachmentSnapshot, {
    itemSelectors: selectors.attachmentItem,
    nameSelectors: selectors.attachmentName,
    listSelectors: selectors.attachmentList,
    expectedNames,
    includeHtml,
  });
}

async function readCleanState(
  page: PageTransport,
  selectors: SelectorsConfig,
): Promise<{
  ok: boolean;
  count: number;
  names: string[];
  toolbarItems: number;
  busyUnnamed: number;
}> {
  const st = {
    ok: false,
    count: -1,
    names: [] as string[],
    toolbarItems: -1,
    busyUnnamed: -1,
  };
  try {
    const snap = await readSnapshot(page, selectors, []);
    st.count = snap.count;
    st.names = extractSnapshotNames(snap);
    st.ok = true;
  } catch {
    // keep defaults
  }
  try {
    const probe = await page.call<{ lists: number; items: number; busyUnnamed: number }>(
      domReadAttachToolbarProbe,
      selectors.attachmentList,
    );
    st.toolbarItems = probe.items;
    st.busyUnnamed = probe.busyUnnamed;
  } catch {
    // keep defaults
  }
  return st;
}

async function clearResidualAttachments(
  page: PageTransport,
  selectors: SelectorsConfig,
  clock: Clock,
  expectedNames: string[] = [],
): Promise<void> {
  const snap = await readSnapshot(page, selectors, expectedNames);
  if (snap.count <= 0) return;
  try {
    await page.call(domClearResidualAttachments, {
      listSelectors: selectors.attachmentList,
      itemSelectors: selectors.attachmentItem,
    });
  } catch {
    // ignore click error; caller verifies clean state
  }
  await clock.sleep(1000);
}

/** Invoke-AllinAttachViaFileChooser 忠実移植 */
export async function attachViaFileChooser(
  page: PageTransport,
  settings: Settings,
  selectors: SelectorsConfig,
  filePath: string,
  clock: Clock,
): Promise<{ ok: boolean; via: string; button: string; menu: string; error: string }> {
  const res = { ok: false, via: "", button: "", menu: "", error: "" };
  let chooserEvt: { mode?: string; backendNodeId?: number } | null = null;
  let interceptEnabled = false;
  const off = page.onEvent("Page.fileChooserOpened", (params) => {
    if (chooserEvt === null) {
      chooserEvt = {
        mode: typeof params.mode === "string" ? params.mode : "",
        backendNodeId:
          typeof params.backendNodeId === "number" ? params.backendNodeId : 0,
      };
    }
  });

  const pump = async (ms: number): Promise<void> => {
    const steps = Math.max(1, Math.ceil(ms / 150));
    for (let i = 0; i < steps && chooserEvt === null; i++) {
      await clock.sleep(150);
    }
  };

  try {
    await assertTrustedOrigin(page, settings.copilotUrl);
    await page.command("Page.enable");
    await page.command("DOM.enable");
    await page.command("Page.setInterceptFileChooserDialog", { enabled: true });
    interceptEnabled = true;

    const btn = await page.call<{
      clicked: boolean;
      label: string;
      inComposer: boolean;
      n: number;
    }>(domClickAttachButton, selectors.input);
    res.button = btn.label;
    if (!btn.clicked) {
      throw new Error("attach_button_not_found");
    }

    await pump(ATTACH_DEFAULTS.menuWaitMs);

    if (chooserEvt === null) {
      const menu = await page.call<{
        clicked: boolean;
        label: string;
        n: number;
        newInputs: number;
      }>(domClickUploadMenu);
      res.menu = menu.label;
      if (menu.clicked) {
        await pump(ATTACH_DEFAULTS.chooserWaitMs);
      }
    }

    const params: { files: string[]; backendNodeId?: number; nodeId?: number } = {
      files: [filePath],
    };
    const evt = chooserEvt as { mode?: string; backendNodeId?: number } | null;
    if (evt && typeof evt.backendNodeId === "number" && evt.backendNodeId > 0) {
      params.backendNodeId = evt.backendNodeId;
      res.via = "fileChooserOpened";
    } else {
      const objId = await page.callObject(domFindFileInput, {
        selectors: [],
        onlyUnseen: true,
      });
      if (objId) {
        await page.command("DOM.getDocument", { depth: 0 });
        const rq = await page.command<{ nodeId?: number }>("DOM.requestNode", {
          objectId: objId,
        });
        if (typeof rq.nodeId === "number" && rq.nodeId > 0) {
          params.nodeId = rq.nodeId;
          res.via = "new-input";
        }
      }
    }

    if (!res.via) {
      throw new Error(`filechooser_not_opened(button=${res.button},menu=${res.menu})`);
    }
    await assertTrustedOrigin(page, settings.copilotUrl);
    await page.command("DOM.setFileInputFiles", params);
    res.ok = true;
  } catch (err) {
    if (err instanceof Fault) throw err;
    res.error = err instanceof Error ? err.message : String(err);
    if (res.button) {
      try {
        for (const type of ["keyDown", "keyUp"]) {
          await page.command("Input.dispatchKeyEvent", {
            type,
            key: "Escape",
            code: "Escape",
            windowsVirtualKeyCode: 27,
          });
        }
      } catch {
        // ignore escape cleanup failure
      }
    }
  } finally {
    off();
    if (interceptEnabled) {
      try {
        await page.command("Page.setInterceptFileChooserDialog", { enabled: false });
      } catch {
        // ignore
      }
    }
  }
  return res;
}

/** Invoke-AllinSetFileInputFile 忠実移植 */
async function setFileInputFile(
  deps: AttachDeps,
  attachment: StagedAttachment,
  fileStates: Map<string, AttachFileCtx>,
): Promise<AttachFileCtx> {
  const { page, settings, selectors } = deps;
  const name = attachment.name;
  let fileSelectors = [...selectors.fileInput, ...selectors.fileInputFallback];
  let inIframe = false;

  try {
    const tag = await page.call<{ picked: number; frame: number }>(
      domTagUploadInput,
      selectors.input,
    );
    if (tag.picked >= 0) {
      const tagSel = 'input[data-allin-upload="1"]';
      inIframe = tag.frame > 0;
      fileSelectors = inIframe ? [tagSel] : [tagSel, ...fileSelectors];
    }
  } catch {
    // fall back to configured selectors
  }

  const clean = await readCleanState(page, selectors);
  let baseMs: number | null = null;
  try {
    const perf = await page.call<number>(domPerformanceNow);
    if (typeof perf === "number" && Number.isFinite(perf)) baseMs = perf;
  } catch {
    baseMs = null;
  }
  const priorSameNameCount = clean.names.filter(
    (n) => Boolean(n) && attachmentNameMatch(n, name),
  ).length;

  const ctx: AttachFileCtx = {
    file: attachment.path,
    name,
    baseChips: clean.count,
    priorNames: clean.names,
    priorNamedCount: clean.names.length,
    baseToolbarItems: clean.toolbarItems,
    baseBusyUnnamed: clean.busyUnnamed,
    baseMs,
    setError: "",
    priorSameNameCount,
    staleUnverified: false,
    uploadDone: false,
    doneBy: "",
    targetId: page.targetId,
  };
  fileStates.set(name, ctx);

  await page.command("DOM.enable");
  const doc = await page.command<{ root?: { nodeId?: number } }>("DOM.getDocument", {
    depth: 1,
  });
  const rootId = doc.root?.nodeId ?? 0;
  let nodeId = 0;

  if (rootId > 0 && !inIframe) {
    for (const sel of fileSelectors) {
      if (!sel) continue;
      try {
        const q = await page.command<{ nodeId?: number }>("DOM.querySelector", {
          nodeId: rootId,
          selector: sel,
        });
        if (typeof q.nodeId === "number" && q.nodeId > 0) {
          nodeId = q.nodeId;
          break;
        }
      } catch {
        // try next selector
      }
    }
  }

  if (nodeId <= 0) {
    const objId = await page.callObject(domFindFileInput, {
      selectors: fileSelectors,
      onlyUnseen: false,
    });
    if (objId) {
      const rq = await page.command<{ nodeId?: number }>("DOM.requestNode", {
        objectId: objId,
      });
      if (typeof rq.nodeId === "number" && rq.nodeId > 0) {
        nodeId = rq.nodeId;
      }
    }
  }

  if (nodeId <= 0) {
    // 入力要素が無い場合は投げずに控え、チップ待ち側で FileChooser へ即切替
    ctx.setError = "file_input_not_found";
    return ctx;
  }

  await assertTrustedOrigin(page, settings.copilotUrl);
  await page.command("DOM.setFileInputFiles", {
    nodeId,
    files: [attachment.path],
  });
  return ctx;
}

/** Wait-AllinChipUploadDone 忠実移植 */
async function waitChipUploadDone(
  deps: AttachDeps,
  expected: string,
  initialSnap: AttachmentSnapshotResult | null,
  ctx: AttachFileCtx,
  timeoutSec: number,
): Promise<{ state: "done" | "failed" | "hidden" | "timeout" | "cancelled"; live: string }> {
  const { page, selectors, clock, hooks } = deps;
  const doneRe = new RegExp(selectors.patterns.uploadDone, "i");
  const failRe = new RegExp(selectors.patterns.uploadFail, "i");
  const deadline = clock.now() + Math.max(30, timeoutSec) * 1000;
  const stableState = { stable: 0 };
  let gone = 0;
  let snap: AttachmentSnapshotResult | null = initialSnap;

  while (true) {
    if (hooks.cancelled()) {
      return { state: "cancelled", live: "" };
    }
    if (snap === null) {
      try {
        snap = await readSnapshot(page, selectors, [expected]);
      } catch {
        snap = null;
      }
    }
    if (snap !== null) {
      const item = findChipItem(snap, expected, ctx.priorSameNameCount > 0);
      if (item === null) {
        gone++;
        if (gone >= 2) {
          return { state: "hidden", live: "" };
        }
      } else {
        gone = 0;
        const r = evaluateChipUploadState(item, doneRe, failRe, stableState);
        if (r === "failed") {
          return { state: "failed", live: item.live };
        }
        if (r === "done") {
          ctx.uploadDone = true;
          ctx.doneBy = item.live && doneRe.test(item.live) ? "live-pattern" : "stable-chip";
          return { state: "done", live: item.live };
        }
      }
    }
    if (clock.now() >= deadline) {
      return { state: "timeout", live: "" };
    }
    snap = null;
    await clock.sleep(ATTACH_DEFAULTS.chipDonePollMs);
  }
}

/** Wait-AllinAttachmentChip 忠実移植 */
async function waitAttachmentChip(
  deps: AttachDeps,
  ctx: AttachFileCtx,
  timeoutSec: number,
  doneWaitSec: number,
): Promise<{ ok: boolean; cancelled: boolean; error: string }> {
  const { page, settings, selectors, clock, hooks } = deps;
  const expected = ctx.name;
  const startedAt = clock.now();
  const deadline =
    startedAt + Math.max(ATTACH_DEFAULTS.chipWaitFloorSec, timeoutSec) * 1000;
  const priorSame = ctx.priorSameNameCount;
  let fallback: { ok: boolean; skipped?: string; via?: string; error?: string } | null = null;
  let lastError = "";

  if (ctx.setError) {
    fallback = await attachViaFileChooser(page, settings, selectors, ctx.file, clock);
    if (!fallback.ok) {
      return {
        ok: false,
        cancelled: false,
        error: `filechooser_failed(${fallback.error})`,
      };
    }
  }

  while (clock.now() < deadline) {
    if (hooks.cancelled()) {
      try {
        await page.call(domClickStop, selectors.stop);
      } catch {
        // ignore
      }
      return { ok: false, cancelled: true, error: "" };
    }
    try {
      const snap = await readSnapshot(page, selectors, [expected]);
      let chipSeen: boolean;
      if (priorSame > 0) {
        const same = snap.items.filter((it) => {
          const names = [it.name, ...it.names];
          return names.some((n) => Boolean(n) && attachmentNameMatch(n, expected));
        });
        chipSeen = same.length > priorSame;
      } else {
        chipSeen = attachmentSnapshotHasName(snap, expected);
      }
      if (chipSeen) {
        const up = await waitChipUploadDone(deps, expected, snap, ctx, doneWaitSec);
        if (up.state === "cancelled") {
          return { ok: false, cancelled: true, error: "" };
        }
        if (up.state === "failed") {
          return { ok: false, cancelled: false, error: `upload_failed(${up.live})` };
        }
        return { ok: true, cancelled: false, error: "" };
      }
    } catch (err) {
      lastError = err instanceof Error ? err.message : String(err);
    }

    if (
      fallback === null &&
      clock.now() - startedAt >= ATTACH_DEFAULTS.chooserFallbackSec * 1000
    ) {
      const cur = await readCleanState(page, selectors);
      const priorLower = new Set(ctx.priorNames.map((n) => n.trim().toLowerCase()));
      const newNames = cur.names.filter(
        (n) => !priorLower.has(n.trim().toLowerCase()),
      );
      const namedUp = cur.names.length > ctx.priorNamedCount;
      const toolbarUp =
        ctx.baseToolbarItems >= 0 && cur.toolbarItems > ctx.baseToolbarItems;
      const busyUp =
        ctx.baseBusyUnnamed >= 0 && cur.busyUnnamed > ctx.baseBusyUnnamed;
      let uploadsNamed = 0;
      if (!(namedUp || newNames.length > 0 || toolbarUp || busyUp)) {
        try {
          const diag = await page.call<AttachDiagnosticResult>(domReadAttachDiagnostic, {
            inputSelectors: selectors.input,
            itemSelectors: selectors.attachmentItem,
            userSelector: selectors.user.join(","),
            expectedNames: [expected],
            baselineMs: ctx.baseMs,
          });
          uploadsNamed = diag.uploadsNamed;
        } catch {
          uploadsNamed = 0;
        }
      }
      if (namedUp || newNames.length > 0 || toolbarUp || busyUp || uploadsNamed > 0) {
        fallback = { ok: false, skipped: "progress" };
      } else {
        fallback = await attachViaFileChooser(page, settings, selectors, ctx.file, clock);
      }
    }

    await clock.sleep(ATTACH_DEFAULTS.chipPollMs);
  }

  if (priorSame > 0) {
    ctx.staleUnverified = true;
    ctx.uploadDone = false;
  }
  return {
    ok: false,
    cancelled: false,
    error: lastError || "attach_chip_timeout",
  };
}

/** Test-AllinNoAttachFailureToast 忠実移植 */
async function checkNoAttachFailureToast(
  page: PageTransport,
  selectors: SelectorsConfig,
  expectedNames: string[],
): Promise<{ ok: boolean; toast: string }> {
  try {
    const diag = await page.call<AttachDiagnosticResult>(domReadAttachDiagnostic, {
      inputSelectors: selectors.input,
      itemSelectors: selectors.attachmentItem,
      userSelector: selectors.user.join(","),
      expectedNames,
      baselineMs: null,
    });
    const bad = diag.toasts.filter((t) =>
      isAttachFailToast(t, selectors.patterns.attachFailToast),
    );
    return { ok: bad.length === 0, toast: bad.join(" || ") };
  } catch {
    return { ok: false, toast: "toast_read_error" };
  }
}

/** Test-AllinAttachFinalState 忠実移植 */
export async function checkAttachFinalState(deps: {
  page: PageTransport;
  selectors: SelectorsConfig;
  expectedNames: string[];
  items: AttachmentSnapshotResult["items"];
  doneNames: string[];
  fileStates: Map<string, AttachFileCtx>;
  state: AttachFinalCheckState;
  clock: Clock;
}): Promise<{ complete: boolean; stall: boolean; missing: string[]; overflow: number; reason: string }> {
  const { page, selectors, expectedNames, items, doneNames, fileStates, state, clock } = deps;
  const missing: string[] = [];
  const pending: string[] = [];
  const seenNames: string[] = [];
  const usedItemIdx = new Set<number>();

  for (const n of expectedNames) {
    let hit = -1;
    for (let i = 0; i < items.length; i++) {
      if (usedItemIdx.has(i)) continue;
      const it = items[i];
      const names = [it.name, ...it.names];
      if (names.some((c) => Boolean(c) && attachmentNameMatch(c, n))) {
        hit = i;
        break;
      }
    }
    if (hit < 0) {
      missing.push(n);
      continue;
    }
    usedItemIdx.add(hit);
    seenNames.push(n);
    if (!doneNames.includes(n)) pending.push(n);
  }

  const res = { complete: false, stall: false, missing, overflow: -1, reason: "" };
  if (missing.length === 0) {
    state.key = null;
    state.sinceMs = null;
    return res;
  }

  const failRe = new RegExp(selectors.patterns.uploadFail, "i");
  const doneRe = new RegExp(selectors.patterns.uploadDone, "i");
  const progressRx =
    /uploading|アップロード中|アップロードしています|読み込み中|処理中|処理しています|processing|\b\d{1,2}\s*%/i;

  let allVisibleClean = true;
  for (const it of items) {
    const live = it.live || "";
    const isFail = Boolean(live && failRe.test(live));
    const isProg = Boolean(live && !doneRe.test(live) && progressRx.test(live));
    if (it.busy || isFail || isProg) {
      allVisibleClean = false;
      break;
    }
  }

  let allExpectedUploadDone = true;
  for (const e of expectedNames) {
    const c = fileStates.get(e);
    if (
      !c ||
      !c.uploadDone ||
      c.staleUnverified ||
      (c.targetId && c.targetId !== page.targetId)
    ) {
      allExpectedUploadDone = false;
      break;
    }
  }

  const minVisible = Math.min(expectedNames.length, 3);
  let overflow = 0;
  try {
    const ov = await page.call<{ n: number; found: boolean; label: string }>(
      domReadAttachOverflowCount,
      { inputSelectors: selectors.input, listSelectors: selectors.attachmentList },
    );
    overflow = ov.found ? ov.n : 0;
  } catch {
    // keep 0
  }
  res.overflow = overflow;

  if (
    pending.length === 0 &&
    allVisibleClean &&
    allExpectedUploadDone &&
    seenNames.length >= minVisible
  ) {
    const toast = await checkNoAttachFailureToast(page, selectors, expectedNames);
    if (toast.ok) {
      res.complete = true;
      return res;
    }
    res.reason = `failure_toast:${toast.toast}`;
  }

  const busyKey = items
    .filter((it) => it.busy || it.live)
    .map((it) => `${it.name}:${String(it.busy)}:${it.live}`)
    .join("|");
  const key = `${[...missing].sort().join("|")}::${[...doneNames].sort().join("|")}::ov=${overflow}::${busyKey}`;
  const now = clock.now();
  if (state.key !== key || state.sinceMs === null) {
    state.key = key;
    state.sinceMs = now;
    return res;
  }
  if (now - state.sinceMs >= ATTACH_DEFAULTS.stallSec * 1000) {
    res.stall = true;
  }
  return res;
}

/** Invoke-AllinCopilotAttachFiles 忠実移植（1ファイルずつ完了確認＋45秒変化なし再添付） */
async function attachFilesOnce(
  deps: AttachDeps,
  attachments: StagedAttachment[],
  attempt: 1 | 2,
): Promise<void> {
  const { page, settings, selectors, clock, hooks } = deps;
  const sizeOf = deps.fileSizeBytes ?? defaultFileSizeBytes;

  await assertTrustedOrigin(page, settings.copilotUrl);
  const expectedNames = attachments.map((a) => a.name);

  if (attempt >= 2) {
    let clean = await readCleanState(page, selectors);
    for (let pass = 1; pass <= 2; pass++) {
      await clearResidualAttachments(page, selectors, clock, expectedNames);
      await clock.sleep(300);
      clean = await readCleanState(page, selectors);
      if (clean.names.length === 0 && clean.toolbarItems <= 0) break;
    }
    if (clean.names.length > 0 || clean.toolbarItems > 0) {
      throw new Error("residual_attachments_not_cleared");
    }
  } else {
    await clearResidualAttachments(page, selectors, clock, expectedNames);
  }

  const fileStates = new Map<string, AttachFileCtx>();

  // 1 ファイルずつタグ付け → setFileInputFiles → チップ可視中に完了確認
  for (const attachment of attachments) {
    if (hooks.cancelled()) throw new Fault("CANCELLED");
    const ctx = await setFileInputFile(deps, attachment, fileStates);
    const mb = Math.ceil(sizeOf(attachment.path) / (1024 * 1024));
    const doneWaitSec = Math.max(
      30,
      ATTACH_DEFAULTS.attachWaitSec + mb * ATTACH_DEFAULTS.attachWaitSecPerMb,
    );
    const wait = await waitAttachmentChip(
      deps,
      ctx,
      ATTACH_DEFAULTS.attachWaitSec,
      doneWaitSec,
    );
    if (wait.cancelled) throw new Fault("CANCELLED");
    if (!wait.ok) {
      throw new Error(`attach_chip_failed(${attachment.name}): ${wait.error}`);
    }
  }

  // 最終完了待機（3 件超で折りたたまれたファイルは個別 uploadDone + 失敗トーストなしで確認）
  const doneRe = new RegExp(selectors.patterns.uploadDone, "i");
  const failRe = new RegExp(selectors.patterns.uploadFail, "i");
  const totalBytes = attachments.reduce((sum, a) => sum + sizeOf(a.path), 0);
  const totalMb = Math.ceil(totalBytes / (1024 * 1024));
  const waitSec =
    ATTACH_DEFAULTS.attachWaitSec + totalMb * ATTACH_DEFAULTS.attachWaitSecPerMb;
  const deadline = clock.now() + Math.max(15, waitSec) * 1000;
  const stableCounts = new Map<string, { stable: number }>();
  const finalCheckState: AttachFinalCheckState = { key: null, sinceMs: null };
  let stalled = false;

  while (clock.now() < deadline) {
    if (hooks.cancelled()) {
      try {
        await page.call(domClickStop, selectors.stop);
      } catch {
        // ignore
      }
      throw new Fault("CANCELLED");
    }
    await clock.sleep(ATTACH_DEFAULTS.chipDonePollMs);
    const snap = await readSnapshot(page, selectors, expectedNames);
    const items = snap.items;

    const failedItems = items.filter((it) => {
      const names = [it.name, ...it.names];
      const isMine = names.some((n) =>
        expectedNames.some((exp) => Boolean(n) && attachmentNameMatch(n, exp)),
      );
      return isMine && Boolean(it.live && failRe.test(it.live));
    });
    if (failedItems.length > 0) {
      throw new Error(`attach_upload_failed(${failedItems[0].live})`);
    }

    const doneNames: string[] = [];
    const usedItemIndexes = new Set<number>();
    for (const exp of expectedNames) {
      let candidateIndex = -1;
      for (let i = 0; i < items.length; i++) {
        if (usedItemIndexes.has(i)) continue;
        const xNames = [items[i].name, ...items[i].names];
        if (xNames.some((n) => Boolean(n) && attachmentNameMatch(n, exp))) {
          candidateIndex = i;
          break;
        }
      }
      if (candidateIndex < 0) continue;
      usedItemIndexes.add(candidateIndex);
      let st = stableCounts.get(exp);
      if (!st) {
        st = { stable: 0 };
        stableCounts.set(exp, st);
      }
      const state = evaluateChipUploadState(items[candidateIndex], doneRe, failRe, st);
      if (state === "done") doneNames.push(exp);
    }

    const allDone =
      usedItemIndexes.size === expectedNames.length &&
      doneNames.length === expectedNames.length;

    if (allDone) {
      // 全チップ見えている場合も失敗トーストが無いことを確認
      const toast = await checkNoAttachFailureToast(page, selectors, expectedNames);
      if (!toast.ok) {
        throw new Error(`attach_failure_toast(${toast.toast})`);
      }
      return;
    }

    const finalCheck = await checkAttachFinalState({
      page,
      selectors,
      expectedNames,
      items,
      doneNames,
      fileStates,
      state: finalCheckState,
      clock,
    });
    if (finalCheck.complete) {
      return;
    }
    if (finalCheck.stall) {
      stalled = true;
      break;
    }
  }

  try {
    await clearResidualAttachments(page, selectors, clock, expectedNames);
  } catch {
    // ignore cleanup error
  }

  if (attempt < 2) {
    hooks.note(
      "ATTACH_RETRIED",
      stalled
        ? "添付状態が 45 秒変化しないため再添付します"
        : "添付完了タイムアウトのため再添付します",
    );
    await attachFilesOnce(deps, attachments, 2);
    return;
  }

  throw new Error(stalled ? "attach_stalled_45s" : "attach_wait_timeout");
}

/**
 * Invoke-AllinAttachWithRecovery 忠実移植：
 * 添付失敗時は HardReset（開き直し）最大 2 回まで再試行し、尽きたら Fault("ATTACH_FAILED") を送出する。
 */
export async function attachFilesWithRecovery(
  deps: AttachDeps,
  attachments: StagedAttachment[],
): Promise<void> {
  if (attachments.length === 0) return;

  for (let reload = 0; reload <= ATTACH_DEFAULTS.maxReloads; reload++) {
    if (deps.hooks.cancelled()) throw new Fault("CANCELLED");
    try {
      await attachFilesOnce(deps, attachments, 1);
      return;
    } catch (err) {
      if (err instanceof Fault && err.code === "CANCELLED") throw err;
      if (reload >= ATTACH_DEFAULTS.maxReloads) {
        throw new Fault("ATTACH_FAILED");
      }
      deps.hooks.note(
        "ATTACH_RETRIED",
        `添付失敗のためページを開き直して再試行 (${reload + 1}/${ATTACH_DEFAULTS.maxReloads})`,
      );
      await deps.onHardReset();
    }
  }
  throw new Fault("ATTACH_FAILED");
}
