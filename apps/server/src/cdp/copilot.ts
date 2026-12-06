import {
  COPILOT_SURFACE_HOSTS,
  sameCopilotSurface,
  type ModelKey,
  type Settings,
} from "@hub/contracts";
import type {
  CopilotSession,
  SessionKind,
  TurnHooks,
  TurnRequest,
  TurnResult,
} from "../ports";
import { Fault } from "../db/store";
import { attachFilesWithRecovery } from "./attach";
import type { ModelsConfig, SelectorsConfig } from "./config";
import {
  domClickNewChat,
  domClickSend,
  domClickStop,
  domClickTempChatOff,
  domFocusChatInput,
  domReadChatInput,
  domReadFreshProbe,
  domReadReplyInfo,
  domReadScreenState,
  domSetEditorCaret,
  domSetEditorCaretEnd,
  domVerifyOrigin,
  type ClickSendResult,
  type FreshProbeResult,
  type ReplyInfoResult,
  type ScreenStateResult,
} from "./dom";
import {
  bannerNamesModel,
  getLimitedModelName,
  selectCopilotModel,
  type ModelExhaustionTracker,
  type ModelSelectOutcome,
} from "./models";
import {
  assertPromptText,
  compactText,
  findPromptResumePoint,
  isInitialNoResponse,
} from "./text";
import type { Clock, PageTransport } from "./transport";

export const COPILOT_TIMINGS = {
  screenReadyTimeoutSec: 60,
  screenReadyPollMs: 500,
  signinGraceSec: 75,
  signinPollMs: 5000,
  signinSettleMs: 2200,
  pageResetRetries: 2,
  hardResetWaitMs: 3000,
  newChatClickWaitMs: 800,
  insertChunkSize: 3000,
  insertSettleMs: 300,
  insertMaxResumes: 6,
  promptRetypeRetries: 2,
  sendButtonWaitSec: 120,
  sendObserveChecks: 3,
  sendObserveIntervalSec: 5,
  initialNoResponseSec: 165,
  bannerConfirmSec: 8,
  busyWaitSec: 300,
  busyRetries: 3,
  responseTimeoutSec: 1800,
  readFailLimit: 10,
  clockJumpSec: 45,
  stopConfirmPolls: 10,
  stopConfirmIntervalMs: 300,
} as const;

const CONTINUE_TEXT = "続けて";

class SendUnknownError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "SendUnknownError";
  }
}

class PromptMismatchError extends Error {
  constructor(
    message: string,
    public readonly matched?: number,
  ) {
    super(message);
    this.name = "PromptMismatchError";
  }
}

export interface SessionContext {
  kind: SessionKind;
  page: PageTransport;
  settings: () => Settings;
  selectors: SelectorsConfig;
  modelsConfig: ModelsConfig;
  tracker: ModelExhaustionTracker;
  clock: Clock;
  runWithSendGate: <T>(fn: () => Promise<T>) => Promise<T>;
  onClose: () => Promise<void>;
  fileSizeBytes?: (path: string) => number;
}

export function isUnloadedTabUrl(url: string): boolean {
  const u = url.trim().toLowerCase();
  return (
    !u ||
    u === "about:blank" ||
    u.startsWith("about:") ||
    u.startsWith("edge://") ||
    u.startsWith("chrome://")
  );
}

export function isDocumentLoading(st: ScreenStateResult): boolean {
  return st.readyState !== undefined && st.readyState !== "complete";
}

export function isScreenLoading(
  st: ScreenStateResult,
  fallbackUrl = "",
): boolean {
  const url = st.url || fallbackUrl;
  return isUnloadedTabUrl(url) || isDocumentLoading(st);
}

export async function readScreenState(
  page: PageTransport,
  settings: Settings,
  selectors: SelectorsConfig,
): Promise<ScreenStateResult> {
  return page.call<ScreenStateResult>(domReadScreenState, {
    inputSelectors: selectors.input,
    fileSelectors: [...selectors.fileInput, ...selectors.fileInputFallback],
    modeSelectors: selectors.mode,
    accountSelectors: selectors.account,
    accountPersonalSelectors: selectors.accountPersonal,
    accountKind: settings.accountKind,
    modelSwitcherSelectors: selectors.modelSwitcher,
    surfaceHosts: [...COPILOT_SURFACE_HOSTS],
    copilotUrl: settings.copilotUrl,
    homePathRegex: selectors.newChatPathRegex,
    account: settings.account,
  });
}

async function readReplyInfo(
  page: PageTransport,
  selectors: SelectorsConfig,
): Promise<ReplyInfoResult> {
  return page.call<ReplyInfoResult>(domReadReplyInfo, {
    answerSelectors: selectors.answer,
    userSelector: selectors.user.join(","),
    noticeSelector: selectors.notice.join(","),
    copySelectors: selectors.copy,
    stopSelectors: selectors.stop,
    conversationSelectors: selectors.conversation,
    limitPattern: selectors.patterns.limit,
    busyPattern: selectors.patterns.busy,
    modelBannerPattern: selectors.patterns.modelBanner,
    copilotErrorPattern: selectors.patterns.copilotError,
    progressPattern: selectors.patterns.progress,
  });
}

async function readFreshProbe(
  page: PageTransport,
  settings: Settings,
  selectors: SelectorsConfig,
): Promise<FreshProbeResult & { replies: number; fresh: boolean }> {
  const probe = await page.call<FreshProbeResult>(domReadFreshProbe, {
    inputSelectors: selectors.input,
    itemSelectors: selectors.attachmentItem,
    userSelector: selectors.user.join(","),
    copilotUrl: settings.copilotUrl,
    homePathRegex: selectors.newChatPathRegex,
    surfaceHosts: [...COPILOT_SURFACE_HOSTS],
  });
  let replies = -1;
  try {
    replies = (await readReplyInfo(page, selectors)).count;
  } catch {
    // keep -1
  }
  const fresh =
    probe.home &&
    probe.users === 0 &&
    replies === 0 &&
    probe.editorLen <= 0 &&
    probe.chips === 0 &&
    !probe.tempChat;
  return { ...probe, replies, fresh };
}

async function sleepCancellable(
  clock: Clock,
  ms: number,
  cancelled: () => boolean,
  sliceMs = 1000,
): Promise<void> {
  let remaining = ms;
  while (remaining > 0) {
    if (cancelled()) throw new Fault("CANCELLED");
    const step = Math.min(remaining, sliceMs);
    await clock.sleep(step);
    remaining -= step;
  }
  if (cancelled()) throw new Fault("CANCELLED");
}

async function hardNavigate(
  page: PageTransport,
  settings: Settings,
  clock: Clock,
  cancelled: () => boolean,
): Promise<void> {
  await page.command("Page.navigate", { url: settings.copilotUrl }, 30000);
  await sleepCancellable(clock, COPILOT_TIMINGS.hardResetWaitMs, cancelled, 500);
}

interface ScreenGateResult {
  ok: boolean;
  signinRequired: boolean;
  state: ScreenStateResult | null;
  faultCode?: string;
}

async function waitScreenReady(
  page: PageTransport,
  settings: Settings,
  selectors: SelectorsConfig,
  clock: Clock,
  cancelled: () => boolean,
  timeoutSec: number = COPILOT_TIMINGS.screenReadyTimeoutSec,
): Promise<ScreenGateResult> {
  const deadline = clock.now() + Math.max(10, timeoutSec) * 1000;
  let last: ScreenStateResult | null = null;
  let homeTransitionAttempted = false;

  while (clock.now() < deadline) {
    if (cancelled()) throw new Fault("CANCELLED");
    try {
      last = await readScreenState(page, settings, selectors);
    } catch {
      last = null;
    }

    if (last) {
      if (isUnloadedTabUrl(last.url || "")) {
        await clock.sleep(COPILOT_TIMINGS.screenReadyPollMs);
        continue;
      }

      const loadingDoc = isDocumentLoading(last);
      const onSurface =
        last.originMatches &&
        sameCopilotSurface(last.url || settings.copilotUrl, settings.copilotUrl);

      if (last.ready && onSurface) {
        if (
          (last.accountStatus === "ok" || last.accountStatus === "skip") &&
          last.workModeOk &&
          !last.workModeAmbiguous
        ) {
          return { ok: true, signinRequired: false, state: last };
        }
        if (!loadingDoc && last.accountStatus === "mismatch") {
          return {
            ok: false,
            signinRequired: false,
            state: last,
            faultCode: "ACCOUNT_MISMATCH",
          };
        }
      }

      if (last.signinRequired && !last.inputVisible) {
        return { ok: false, signinRequired: true, state: last };
      }

      if (
        !loadingDoc &&
        onSurface &&
        last.surface === "home" &&
        !last.homeComposer &&
        !homeTransitionAttempted
      ) {
        homeTransitionAttempted = true;
        try {
          await page.call(domClickNewChat);
        } catch {
          // keep waiting
        }
      }
    }

    await clock.sleep(COPILOT_TIMINGS.screenReadyPollMs);
  }

  const lastUnloaded = !last || isUnloadedTabUrl(last.url || "");
  const lastLoadingDoc = Boolean(last && isDocumentLoading(last));
  const lastOnSurface = Boolean(
    last &&
      !lastUnloaded &&
      last.originMatches &&
      sameCopilotSurface(last.url || settings.copilotUrl, settings.copilotUrl),
  );

  if (last?.ready && lastOnSurface) {
    if (
      (last.accountStatus === "ok" || last.accountStatus === "skip") &&
      last.workModeOk &&
      !last.workModeAmbiguous
    ) {
      return { ok: true, signinRequired: false, state: last };
    }
    if (!lastLoadingDoc) {
      if (last.accountStatus === "pending" || last.accountStatus === "mismatch") {
        return {
          ok: false,
          signinRequired: false,
          state: last,
          faultCode: "ACCOUNT_MISMATCH",
        };
      }
      if (last.accountStatus === "ambiguous" || last.workModeAmbiguous) {
        return {
          ok: false,
          signinRequired: false,
          state: last,
          faultCode: "UNKNOWN_DOM",
        };
      }
      if (!last.workModeOk) {
        return {
          ok: false,
          signinRequired: false,
          state: last,
          faultCode: "WORK_MODE_REQUIRED",
        };
      }
    }
  }

  if (last && !lastUnloaded && last.signinRequired && !last.inputVisible) {
    return { ok: false, signinRequired: true, state: last };
  }
  return {
    ok: false,
    signinRequired: false,
    state: last,
    faultCode: "UNKNOWN_DOM",
  };
}

/** Wait-AllinSigninResolved + Resolve-AllinScreenGate 忠実移植（75 秒自動サインイン待ち） */
async function resolveScreenGate(
  page: PageTransport,
  settings: Settings,
  selectors: SelectorsConfig,
  gate: ScreenGateResult,
  clock: Clock,
  cancelled: () => boolean,
): Promise<ScreenGateResult> {
  if (gate.ok || !gate.signinRequired) return gate;

  // C6: 入力欄が見えていれば URL の auth 等でサインイン画面扱いしない
  if (gate.state?.inputVisible) {
    try {
      await page.call(domClickNewChat);
    } catch {
      // ignore
    }
    const deadline = clock.now() + COPILOT_TIMINGS.screenReadyTimeoutSec * 1000;
    let st = gate.state;
    let toSignin = false;
    while (clock.now() < deadline) {
      if (cancelled()) throw new Fault("CANCELLED");
      st = await readScreenState(page, settings, selectors);
      if (st.ready && (st.accountStatus === "ok" || st.accountStatus === "skip") && st.workModeOk) {
        return { ok: true, signinRequired: false, state: st };
      }
      if (st.signinRequired && !st.inputVisible) {
        toSignin = true;
        break;
      }
      await clock.sleep(1000);
    }
    if (!toSignin) {
      return {
        ok: false,
        signinRequired: false,
        state: st,
        faultCode: "UNKNOWN_DOM",
      };
    }
  }

  // 75 秒自動サインイン待ち（5 秒ごと確認）
  const deadline = clock.now() + COPILOT_TIMINGS.signinGraceSec * 1000;
  let lastGate = gate;
  while (true) {
    if (cancelled()) throw new Fault("CANCELLED");
    let st: ScreenStateResult | null = null;
    try {
      st = await readScreenState(page, settings, selectors);
    } catch {
      // keep null
    }
    if (
      st &&
      !isUnloadedTabUrl(st.url || "") &&
      (st.ready || (!isDocumentLoading(st) && !st.signinRequired && st.url && st.originMatches))
    ) {
      await sleepCancellable(clock, COPILOT_TIMINGS.signinSettleMs, cancelled, 500);
      const next = await waitScreenReady(page, settings, selectors, clock, cancelled);
      lastGate = next;
      if (next.ok || !next.signinRequired) return next;
    }
    if (clock.now() >= deadline) break;
    await sleepCancellable(clock, COPILOT_TIMINGS.signinPollMs, cancelled, 500);
  }
  return {
    ok: false,
    signinRequired: true,
    state: lastGate.state,
    faultCode: "SIGNIN_REQUIRED",
  };
}

/** Invoke-AllinFreshChat 忠実移植 */
async function ensureFreshChat(
  page: PageTransport,
  settings: Settings,
  selectors: SelectorsConfig,
  clock: Clock,
  cancelled: () => boolean,
): Promise<{ alreadyFresh: boolean; tempChat: boolean; hardReset: boolean }> {
  let probe: (FreshProbeResult & { replies: number; fresh: boolean }) | null = null;
  try {
    probe = await readFreshProbe(page, settings, selectors);
  } catch {
    // keep null
  }

  if (probe?.fresh) {
    return { alreadyFresh: true, tempChat: false, hardReset: false };
  }

  if (probe?.tempChat) {
    await hardNavigate(page, settings, clock, cancelled);
    let p2: (FreshProbeResult & { replies: number; fresh: boolean }) | null = null;
    try {
      p2 = await readFreshProbe(page, settings, selectors);
    } catch {
      // keep null
    }
    let temp = Boolean(p2?.tempChat);
    if (temp) {
      let offClicked = false;
      try {
        const off = await page.call<{ clicked: boolean; label: string }>(domClickTempChatOff);
        offClicked = off.clicked;
      } catch {
        // keep false
      }
      if (offClicked) {
        for (let i = 0; i < 6 && temp; i++) {
          await sleepCancellable(clock, 500, cancelled, 250);
          try {
            temp = (await readFreshProbe(page, settings, selectors)).tempChat;
          } catch {
            // keep checking
          }
        }
      }
    }
    return { alreadyFresh: false, tempChat: temp, hardReset: true };
  }

  let clicked = false;
  try {
    const r = await page.call<{ clicked: boolean }>(domClickNewChat);
    clicked = r.clicked;
  } catch {
    // keep false
  }

  if (clicked) {
    await sleepCancellable(clock, COPILOT_TIMINGS.newChatClickWaitMs, cancelled, 400);
    return { alreadyFresh: false, tempChat: false, hardReset: false };
  }

  await hardNavigate(page, settings, clock, cancelled);
  return { alreadyFresh: false, tempChat: false, hardReset: true };
}

/** Invoke-AllinGateWithRecovery 忠実移植 */
async function passGateWithRecovery(
  page: PageTransport,
  settings: Settings,
  selectors: SelectorsConfig,
  clock: Clock,
  cancelled: () => boolean,
  options: { fresh: boolean; hardReset?: boolean },
): Promise<void> {
  let tempOn = false;
  const maxAttempts = COPILOT_TIMINGS.pageResetRetries;

  for (let attempt = 0; attempt <= maxAttempts; attempt++) {
    if (cancelled()) throw new Fault("CANCELLED");

    if (attempt === 0 && options.hardReset) {
      await hardNavigate(page, settings, clock, cancelled);
    }

    if (attempt > 0 && tempOn) {
      const fr = await ensureFreshChat(page, settings, selectors, clock, cancelled);
      tempOn = fr.tempChat;
    } else if (attempt > 0) {
      await hardNavigate(page, settings, clock, cancelled);
    } else if (options.fresh) {
      const fr = await ensureFreshChat(page, settings, selectors, clock, cancelled);
      tempOn = fr.tempChat;
    }

    let gate = await waitScreenReady(page, settings, selectors, clock, cancelled);
    gate = await resolveScreenGate(page, settings, selectors, gate, clock, cancelled);

    if (gate.signinRequired) {
      throw new Fault("SIGNIN_REQUIRED");
    }
    if (gate.faultCode === "ACCOUNT_MISMATCH") {
      throw new Fault("ACCOUNT_MISMATCH");
    }
    if (gate.faultCode === "WORK_MODE_REQUIRED") {
      throw new Fault("WORK_MODE_REQUIRED");
    }

    if (gate.ok) {
      const probe = await readFreshProbe(page, settings, selectors);
      tempOn = probe.tempChat;
      if (tempOn) {
        // 一時的なチャットがオンのままなら開き直し＆OFF 確認
        if (attempt >= maxAttempts) {
          throw new Fault("TEMP_CHAT_ON");
        }
        continue;
      }
      if ((options.fresh || attempt > 0) && (probe.users > 0 || probe.replies > 0)) {
        if (attempt >= maxAttempts) {
          throw new Fault("CONVERSATION_MISMATCH");
        }
        continue;
      }
      return;
    }

    if (attempt >= maxAttempts) {
      throw new Fault(gate.faultCode ?? "UNKNOWN_DOM");
    }
  }
}

async function clearChatInput(
  page: PageTransport,
  selectors: SelectorsConfig,
  clock: Clock,
): Promise<void> {
  const cur = await page.call<{ found: boolean; text: string }>(
    domReadChatInput,
    selectors.input,
  );
  if (!cur.found || compactText(cur.text).length === 0) return;
  await page.call(domFocusChatInput, selectors.input);
  await page.command("Input.dispatchKeyEvent", {
    type: "rawKeyDown",
    key: "a",
    code: "KeyA",
    windowsVirtualKeyCode: 65,
    nativeVirtualKeyCode: 65,
    modifiers: 2,
  });
  await page.command("Input.dispatchKeyEvent", {
    type: "keyUp",
    key: "a",
    code: "KeyA",
    windowsVirtualKeyCode: 65,
    nativeVirtualKeyCode: 65,
    modifiers: 2,
  });
  await clock.sleep(120);
  await page.command("Input.dispatchKeyEvent", {
    type: "rawKeyDown",
    key: "Backspace",
    code: "Backspace",
    windowsVirtualKeyCode: 8,
    nativeVirtualKeyCode: 8,
    modifiers: 0,
  });
  await page.command("Input.dispatchKeyEvent", {
    type: "keyUp",
    key: "Backspace",
    code: "Backspace",
    windowsVirtualKeyCode: 8,
    nativeVirtualKeyCode: 8,
    modifiers: 0,
  });
  await clock.sleep(200);
}

/** Invoke-AllinInsertPrompt 忠実移植 */
async function insertPrompt(
  page: PageTransport,
  settings: Settings,
  selectors: SelectorsConfig,
  prompt: string,
  clock: Clock,
  cancelled: () => boolean,
  chunkSize: number = COPILOT_TIMINGS.insertChunkSize,
): Promise<void> {
  const originCheck = await page.call<{ ok: boolean }>(
    domVerifyOrigin,
    settings.copilotUrl,
    [...COPILOT_SURFACE_HOSTS],
  );
  if (!originCheck.ok) throw new Fault("CONVERSATION_MISMATCH");

  await clearChatInput(page, selectors, clock);
  const focused = await page.call<{ ok: boolean }>(domFocusChatInput, selectors.input);
  if (!focused.ok) throw new Fault("UNKNOWN_DOM");

  const start = await page.call<{ found: boolean; text: string }>(
    domReadChatInput,
    selectors.input,
  );
  if (!start.found) throw new Fault("UNKNOWN_DOM");
  if (compactText(start.text).length > 0) {
    throw new PromptMismatchError("input_not_empty");
  }

  let pos = 0;
  let resumes = 0;
  let stalls = 0;

  while (pos < prompt.length) {
    if (cancelled()) throw new Fault("CANCELLED");
    const check = await page.call<{ ok: boolean }>(
      domVerifyOrigin,
      settings.copilotUrl,
      [...COPILOT_SURFACE_HOSTS],
    );
    if (!check.ok) throw new Fault("CONVERSATION_MISMATCH");

    let len = Math.min(chunkSize, prompt.length - pos);
    if (pos + len < prompt.length) {
      const sliceEnd = pos + len - 1;
      const lineEnd = prompt.lastIndexOf("\n", sliceEnd);
      if (lineEnd >= pos + Math.floor(len / 2)) {
        len = lineEnd - pos + 1;
      } else {
        const lastCode = prompt.charCodeAt(pos + len - 1);
        if (
          (lastCode >= 0xd800 && lastCode <= 0xdbff) ||
          prompt[pos + len - 1] === "\r"
        ) {
          len = Math.max(1, len - 1);
        }
      }
    }
    const chunk = prompt.slice(pos, pos + len);
    if (pos > 0 || resumes > 0) {
      const endRes = await page.call<{ ok: boolean }>(domSetEditorCaretEnd, selectors.input);
      if (!endRes.ok) throw new Fault("UNKNOWN_DOM");
    } else {
      await page.call(domFocusChatInput, selectors.input);
    }

    await page.command("Input.insertText", { text: chunk }, 30000);
    if (COPILOT_TIMINGS.insertSettleMs > 0) {
      await clock.sleep(COPILOT_TIMINGS.insertSettleMs);
    }

    const cur = await page.call<{ found: boolean; text: string }>(
      domReadChatInput,
      selectors.input,
    );
    if (!cur.found) throw new Fault("UNKNOWN_DOM");

    const want = compactText(prompt.slice(0, pos + len)).length;
    const rp = findPromptResumePoint(prompt, cur.text);
    if (!rp.ok) {
      throw new PromptMismatchError("prompt_chunk_mismatch", rp.matched);
    }
    if (rp.compact === want) {
      pos += len;
      stalls = 0;
      continue;
    }
    if (rp.compact > want) {
      throw new PromptMismatchError("prompt_chunk_overflow");
    }
    resumes++;
    if (rp.pos <= pos) stalls++;
    else stalls = 0;
    if (resumes > COPILOT_TIMINGS.insertMaxResumes || stalls >= 3) {
      throw new PromptMismatchError("prompt_chunk_stalled");
    }
    pos = rp.pos;
  }

  if (COPILOT_TIMINGS.insertSettleMs > 0) {
    await clock.sleep(COPILOT_TIMINGS.insertSettleMs);
  }
  const finalRead = await page.call<{ found: boolean; text: string }>(
    domReadChatInput,
    selectors.input,
  );
  if (!finalRead.found) throw new Fault("UNKNOWN_DOM");
  assertPromptText(prompt, finalRead.text);
}

interface SendProbe {
  compact: string | null;
  users: number;
  generating: boolean;
}

/** Get-AllinSendProbe 忠実移植 */
async function readSendProbe(
  page: PageTransport,
  selectors: SelectorsConfig,
): Promise<SendProbe> {
  let compact: string | null = null;
  try {
    const r = await page.call<{ found: boolean; text: string }>(
      domReadChatInput,
      selectors.input,
    );
    if (r.found) compact = compactText(r.text);
  } catch {
    compact = null;
  }
  let users = -1;
  let generating = false;
  try {
    const info = await readReplyInfo(page, selectors);
    users = info.users;
    generating = info.generating;
  } catch {
    // keep defaults
  }
  return { compact, users, generating };
}

/** Resolve-AllinSendOutcome 忠実移植（5 秒おき 3 回観測） */
async function resolveSendOutcome(
  page: PageTransport,
  selectors: SelectorsConfig,
  prompt: string,
  before: SendProbe | null,
  clock: Clock,
  cancelled: () => boolean,
): Promise<"sent" | "not_sent" | "unknown"> {
  const pc = compactText(prompt);
  let p: SendProbe | null = null;
  for (let i = 1; i <= COPILOT_TIMINGS.sendObserveChecks; i++) {
    await sleepCancellable(
      clock,
      COPILOT_TIMINGS.sendObserveIntervalSec * 1000,
      cancelled,
      500,
    );
    p = await readSendProbe(page, selectors);
    const more = before !== null && before.users >= 0 && p.users > before.users;
    if (more || p.generating || (p.compact !== null && p.compact.length === 0)) {
      return "sent";
    }
  }
  if (
    p !== null &&
    p.compact === pc &&
    !p.generating &&
    (before === null || p.users === before.users)
  ) {
    return "not_sent";
  }
  return "unknown";
}

/**
 * Send-AllinPrompt 忠実移植：
 * - Lexical 入力検証（不一致時は再入力最大 2 回、それでも不一致なら送信せず Fault("INPUT_MISMATCH")）
 * - 送信ボタンから フィードバック|feedback 除外
 * - 送信成否不明時は再クリックせず SendUnknownError を送出（呼び出し側で会話破棄→1 回再送）
 */
async function sendPrompt(
  ctx: SessionContext,
  prompt: string,
  cancelled: () => boolean,
  onSent?: () => void,
): Promise<void> {
  const settings = ctx.settings();
  let chunkSize: number = COPILOT_TIMINGS.insertChunkSize;
  let previousMatch: number | undefined;

  for (let attempt = 0; ; attempt++) {
    if (cancelled()) throw new Fault("CANCELLED");
    try {
      await ctx.page.call(domSetEditorCaret, ctx.selectors.input);
      await insertPrompt(
        ctx.page,
        settings,
        ctx.selectors,
        prompt,
        ctx.clock,
        cancelled,
        chunkSize,
      );
      break;
    } catch (err) {
      if (err instanceof Fault && err.code !== "INPUT_MISMATCH") throw err;
      const matched = err instanceof PromptMismatchError ? err.matched : undefined;
      const repeatMismatch = matched !== undefined && matched === previousMatch;
      previousMatch = matched;
      if (attempt >= COPILOT_TIMINGS.promptRetypeRetries || repeatMismatch) {
        throw new Fault("INPUT_MISMATCH");
      }
      chunkSize = Math.max(2, chunkSize >> 1);
    }
  }

  await ctx.runWithSendGate(async () => {
    if (cancelled()) throw new Fault("CANCELLED");

    let before: SendProbe | null = null;
    try {
      before = await readSendProbe(ctx.page, ctx.selectors);
    } catch {
      // keep null
    }

    const deadline = ctx.clock.now() + COPILOT_TIMINGS.sendButtonWaitSec * 1000;
    while (true) {
      if (cancelled()) throw new Fault("CANCELLED");
      try {
        const clickRes = await ctx.page.call<ClickSendResult>(
          domClickSend,
          settings.copilotUrl,
          [...COPILOT_SURFACE_HOSTS],
        );
        if (clickRes.originMismatch) {
          throw new Fault("CONVERSATION_MISMATCH");
        }
        if (clickRes.clicked) {
          onSent?.();
          return;
        }
        if (ctx.clock.now() >= deadline) {
          throw new Fault("SEND_UNCONFIRMED");
        }
        await sleepCancellable(ctx.clock, 1000, cancelled, 500);
      } catch (err) {
        if (err instanceof Fault) throw err;
        // 送信クリックの成否が不明：再クリックは絶対に行わず、観測で確定させる
        const outcome = await resolveSendOutcome(
          ctx.page,
          ctx.selectors,
          prompt,
          before,
          ctx.clock,
          cancelled,
        );
        if (outcome === "sent") {
          onSent?.();
          return;
        }
        throw new SendUnknownError(`send_outcome_${outcome}`);
      }
    }
  });
}

async function stopAndConfirmCancel(
  page: PageTransport,
  selectors: SelectorsConfig,
  clock: Clock,
): Promise<never> {
  try {
    await page.call(domClickStop, selectors.stop);
  } catch {
    // check generating state below
  }
  for (let i = 0; i < COPILOT_TIMINGS.stopConfirmPolls; i++) {
    await clock.sleep(COPILOT_TIMINGS.stopConfirmIntervalMs);
    try {
      const info = await readReplyInfo(page, selectors);
      if (!info.generating) {
        throw new Fault("CANCELLED");
      }
    } catch (err) {
      if (err instanceof Fault) throw err;
    }
  }
  throw new Fault("STOP_UNCONFIRMED");
}

type WaitReplyOutcome =
  | { kind: "done"; html: string; conversation: string }
  | { kind: "model_limit"; detail: string; bannerText: string }
  | { kind: "no_response" };

/** Wait-AllinReply 忠実移植 */
async function waitForReply(
  ctx: SessionContext,
  opts: {
    baselineReplies: number;
    modelUsed: ModelKey;
    selectedLabel: string;
    selectedIdentity: string;
    modelGenAtSend: number;
    hooks: TurnHooks;
    onBusyContinue: () => void;
  },
): Promise<WaitReplyOutcome> {
  const settings = ctx.settings();
  const pollMs = Math.max(200, ctx.selectors.pollIntervalMs);

  let baselineReplies = opts.baselineReplies;
  let t0 = ctx.clock.now();
  let lastPoll: number | null = null;
  let bannerSince: number | null = null;
  let readFails = 0;
  let responded = false;
  let replyTextSeen = false;
  let maxActivityLen = 0;
  let errorRuns = 0;
  let busyCount = 0;
  let sawGenerating = false;
  let stopped = 0;
  let stable = 0;
  let prevText = "";
  let lastSnapshotHtml = "";
  let lastProgress = "";
  let conversation = "";

  while (true) {
    if (opts.hooks.cancelled()) {
      await stopAndConfirmCancel(ctx.page, ctx.selectors, ctx.clock);
    }

    await ctx.clock.sleep(pollMs);

    if (opts.hooks.cancelled()) {
      await stopAndConfirmCancel(ctx.page, ctx.selectors, ctx.clock);
    }

    const now = ctx.clock.now();
    // スリープ復帰等の時計ジャンプ補正（AllinTurn 45 秒規則）
    if (lastPoll !== null) {
      const gapSec = (now - lastPoll) / 1000 - pollMs / 1000;
      if (gapSec >= COPILOT_TIMINGS.clockJumpSec) {
        const shiftMs = gapSec * 1000;
        t0 += shiftMs;
        if (bannerSince !== null) bannerSince += shiftMs;
      }
    }
    lastPoll = now;

    if ((now - t0) / 1000 >= COPILOT_TIMINGS.responseTimeoutSec) {
      throw new Fault("RESPONSE_TIMEOUT");
    }

    // 共有トラッカーで別ワーカーが同モデルの上限を検知した場合の早期フォールバック（Test-AllinSharedFallbackPending）
    if (
      opts.modelUsed !== "auto" &&
      ctx.tracker.gen > opts.modelGenAtSend &&
      (ctx.tracker.isKeyExhausted(opts.modelUsed) ||
        ctx.tracker.isLabelExhausted(opts.selectedLabel)) &&
      !replyTextSeen &&
      !(responded && maxActivityLen >= 200)
    ) {
      return {
        kind: "model_limit",
        detail: `shared_exhaustion:${opts.modelUsed}`,
        bannerText: "",
      };
    }

    let info: ReplyInfoResult;
    try {
      info = await readReplyInfo(ctx.page, ctx.selectors);
      readFails = 0;
    } catch {
      readFails++;
      if (readFails >= COPILOT_TIMINGS.readFailLimit) {
        throw new Fault("CDP_OFFLINE");
      }
      continue;
    }

    // 応答待ち途中のオリジン遷移（サインイン切れ等。m365 ↔ copilot.cloud は同一面として許容）
    if (info.url && !sameCopilotSurface(info.url, settings.copilotUrl)) {
      const resolved = await resolveScreenGate(
        ctx.page,
        settings,
        ctx.selectors,
        { ok: false, signinRequired: true, state: null },
        ctx.clock,
        () => opts.hooks.cancelled(),
      );
      if (resolved.signinRequired) {
        throw new Fault("SIGNIN_REQUIRED");
      }
      throw new Fault("CONVERSATION_MISMATCH");
    }

    if (info.conversation) {
      conversation = info.conversation;
    }

    const gen = info.generating;
    if (gen) sawGenerating = true;

    const isNew = info.count > baselineReplies;
    const trimmed = info.text.trim();
    const length = trimmed.length;
    const hasReplyText = isNew && length > 0;

    if (hasReplyText || info.panels > 0 || info.activityLen > 0) {
      responded = true;
    }
    if (hasReplyText) {
      replyTextSeen = true;
    }
    if (info.activityLen > maxActivityLen) {
      maxActivityLen = info.activityLen;
    }

    // 進捗通知（コーディングと実行・Ns 間の推論・cot-...-activity-panel）
    if (info.progressLabel && info.progressLabel !== lastProgress) {
      lastProgress = info.progressLabel;
      opts.hooks.progress(info.progressLabel);
    }

    // 暫定本文スナップショット通知
    if (isNew && info.answerHtml && info.answerHtml !== lastSnapshotHtml) {
      lastSnapshotHtml = info.answerHtml;
      opts.hooks.snapshot(info.answerHtml);
    }

    // 返事の本文が出る前の通知バナー確認（165 秒を待たずに上限・エラーを見分ける）
    if (!replyTextSeen) {
      const actionableBanner =
        Boolean(info.banner) &&
        opts.modelUsed !== "auto" &&
        bannerNamesModel(info.bannerText, [opts.selectedLabel, opts.selectedIdentity]);

      if (actionableBanner) {
        if (bannerSince === null) bannerSince = now;
        if (!gen && (now - bannerSince) / 1000 >= COPILOT_TIMINGS.bannerConfirmSec) {
          return {
            kind: "model_limit",
            detail: `banner:${info.banner ?? ""}`,
            bannerText: info.bannerText,
          };
        }
      } else {
        bannerSince = null;
      }

      if (info.error && !info.busy && !gen) {
        errorRuns++;
        if (errorRuns >= 2) {
          throw new Fault("COPILOT_UNAVAILABLE");
        }
      } else {
        errorRuns = 0;
      }
    }

    // 初動無応答 165 秒（gen=false かつ進捗 0 のときだけ発動）
    if (!responded && !info.busy && !info.limit) {
      if ((now - t0) / 1000 >= COPILOT_TIMINGS.initialNoResponseSec) {
        if (isInitialNoResponse(gen, info, isNew, length)) {
          return { kind: "no_response" };
        }
      }
      continue;
    }

    if (gen) {
      stopped = 0;
      stable = 0;
      prevText = info.text;
      continue;
    }

    stopped++;

    // 上限・混雑の文言（生成停止が 2 回続いた時点で判定）
    if (stopped >= 2 && (info.limit || info.busy)) {
      if (info.limit) {
        return {
          kind: "model_limit",
          detail: `limit:${info.limit}`,
          bannerText: info.bannerText || info.limit,
        };
      }
      if (info.busy) {
        if (busyCount >= COPILOT_TIMINGS.busyRetries) {
          throw new Fault("COPILOT_BUSY");
        }
        busyCount++;
        opts.hooks.note(
          "BUSY_RETRIED",
          `混雑検知（${info.busy}）のため待機して「続けて」を送信します (${busyCount}/${COPILOT_TIMINGS.busyRetries})`,
        );
        await sleepCancellable(
          ctx.clock,
          COPILOT_TIMINGS.busyWaitSec * 1000,
          () => opts.hooks.cancelled(),
          1000,
        );
        t0 += COPILOT_TIMINGS.busyWaitSec * 1000;
        lastPoll = ctx.clock.now();
        baselineReplies = info.count;
        await sendPrompt(ctx, CONTINUE_TEXT, () => opts.hooks.cancelled());
        opts.onBusyContinue();
        stopped = 0;
        stable = 0;
        prevText = "";
        responded = false;
        replyTextSeen = false;
        continue;
      }
    }

    // 完了判定（停止ボタン消滅／コピー操作出現＋本文安定）
    if (isNew && length > 0 && !info.busy && !info.limit) {
      if (info.text === prevText) {
        stable++;
      } else {
        prevText = info.text;
        stable = 1;
      }
      const needed = sawGenerating || info.copyReady ? 2 : 3;
      if (stable >= needed) {
        return {
          kind: "done",
          html: info.answerHtml || `<p>${info.text}</p>`,
          conversation,
        };
      }
    } else {
      stable = 0;
      prevText = info.text;
    }
  }
}

export class CopilotTurnSession implements CopilotSession {
  readonly kind: SessionKind;
  private closed = false;
  private extraUserTurns = 0;

  constructor(private readonly ctx: SessionContext) {
    this.kind = ctx.kind;
  }

  async turn(req: TurnRequest, hooks: TurnHooks): Promise<TurnResult> {
    if (this.closed) throw new Fault("CDP_OFFLINE");

    let targetModel: ModelKey = req.model;
    let modelFallbackTried = false;
    let noResponseRetried = false;
    let sendUnknownRetried = false;
    let forceFresh = req.expectedTurnIndex <= 1;
    let forceHardReset = false;
    const isCancelled = (): boolean => hooks.cancelled();

    while (true) {
      if (isCancelled()) throw new Fault("CANCELLED");

      const settings = this.ctx.settings();
      const origin = new URL(settings.copilotUrl).origin;

      // 1. launch（画面ゲート・新規会話 or 継続会話の照合）
      hooks.step("launch");
      await passGateWithRecovery(
        this.ctx.page,
        settings,
        this.ctx.selectors,
        this.ctx.clock,
        isCancelled,
        { fresh: forceFresh, hardReset: forceHardReset },
      );

      if (!forceFresh && req.expectedTurnIndex >= 2) {
        const probe = await readFreshProbe(this.ctx.page, settings, this.ctx.selectors);
        const expectedExistingUsers = req.expectedTurnIndex - 1 + this.extraUserTurns;
        if (probe.users !== expectedExistingUsers) {
          throw new Fault("CONVERSATION_MISMATCH");
        }
      } else if (forceFresh) {
        this.extraUserTurns = 0;
      }

      // 2. model（モデル切替）
      hooks.step("model", targetModel);
      const modelGenAtSend = this.ctx.tracker.gen;
      let selection: ModelSelectOutcome;
      if (targetModel !== "auto" && this.ctx.tracker.isKeyExhausted(targetModel)) {
        hooks.note(
          "MODEL_FALLBACK",
          `${targetModel} は上限検知済みのため auto に切り替えて実行します`,
        );
        targetModel = "auto";
        modelFallbackTried = true;
      }

      selection = await selectCopilotModel({
        page: this.ctx.page,
        origin,
        modelKey: targetModel,
        modelsConfig: this.ctx.modelsConfig,
        tracker: this.ctx.tracker,
        clock: this.ctx.clock,
        cancelled: isCancelled,
        accountKind: settings.accountKind,
      });

      if (selection.cleanupUnconfirmed) {
        await passGateWithRecovery(
          this.ctx.page,
          settings,
          this.ctx.selectors,
          this.ctx.clock,
          isCancelled,
          { fresh: forceFresh, hardReset: true },
        );
      }

      if (targetModel !== "auto" && selection.modelUsed === "auto") {
        if (selection.fallbackReason === "exhausted") {
          hooks.note(
            "MODEL_FALLBACK",
            `${targetModel} は利用上限のため auto に切り替えます`,
          );
          modelFallbackTried = true;
        } else {
          hooks.note(
            "MODEL_UNAVAILABLE",
            `${targetModel} を選択できないため auto で実行します`,
          );
        }
      }

      const modelUsed = selection.modelUsed;

      // 3. attach（1 ファイルずつ完了確認・8秒 FileChooser・45秒再添付・最大2回開き直し）
      hooks.step("attach");
      if (!req.skipAttachments && req.attachments.length > 0) {
        await attachFilesWithRecovery(
          {
            page: this.ctx.page,
            settings,
            selectors: this.ctx.selectors,
            clock: this.ctx.clock,
            hooks,
            fileSizeBytes: this.ctx.fileSizeBytes,
            onHardReset: async () => {
              await passGateWithRecovery(
                this.ctx.page,
                settings,
                this.ctx.selectors,
                this.ctx.clock,
                isCancelled,
                { fresh: true, hardReset: true },
              );
              const reSel = await selectCopilotModel({
                page: this.ctx.page,
                origin,
                modelKey: modelUsed,
                modelsConfig: this.ctx.modelsConfig,
                tracker: this.ctx.tracker,
                clock: this.ctx.clock,
                cancelled: isCancelled,
                accountKind: settings.accountKind,
              });
              selection = reSel;
            },
          },
          req.attachments,
        );
      }

      // 4. send（Lexical 入力検証・フィードバック除外送信・成否不明時は会話破棄して1回再送）
      hooks.step("send");
      let baselineReplies = 0;
      try {
        baselineReplies = (await readReplyInfo(this.ctx.page, this.ctx.selectors)).count;
      } catch {
        // keep 0
      }

      try {
        await sendPrompt(this.ctx, req.prompt, isCancelled, () => hooks.sent());
      } catch (err) {
        if (err instanceof SendUnknownError) {
          if (!sendUnknownRetried) {
            sendUnknownRetried = true;
            forceFresh = true;
            forceHardReset = true;
            hooks.note(
              "RESENT_SEND_UNKNOWN",
              "送信成否を確認できなかったため会話を破棄して新規会話で 1 回再送します",
            );
            continue;
          }
          throw new Fault("SEND_UNCONFIRMED");
        }
        throw err;
      }

      // 5. generate（進捗検知・165秒初動無応答・上限バナー・混雑・キャンセル停止確認）
      hooks.step("generate");
      const waitOutcome = await waitForReply(this.ctx, {
        baselineReplies,
        modelUsed,
        selectedLabel: selection.label,
        selectedIdentity: selection.identity,
        modelGenAtSend,
        hooks,
        onBusyContinue: () => {
          this.extraUserTurns++;
        },
      });

      if (waitOutcome.kind === "model_limit") {
        if (modelUsed !== "auto") {
          const limitedName = getLimitedModelName(
            selection.label,
            waitOutcome.bannerText,
          );
          this.ctx.tracker.markExhausted(
            modelUsed,
            selection.label || limitedName,
            selection.identity || limitedName,
          );
          if (!modelFallbackTried) {
            modelFallbackTried = true;
            targetModel = "auto";
            forceFresh = true;
            forceHardReset = true;
            hooks.note(
              "MODEL_FALLBACK",
              `${limitedName} の利用上限に達したため auto に切り替えて再送します`,
            );
            continue;
          }
        }
        throw new Fault("COPILOT_LIMIT_AUTO");
      }

      if (waitOutcome.kind === "no_response") {
        if (!noResponseRetried) {
          noResponseRetried = true;
          forceFresh = true;
          forceHardReset = true;
          hooks.note(
            "RESENT_NO_RESPONSE",
            "165 秒応答が始まらなかったため新規会話で 1 回再送します",
          );
          continue;
        }
        throw new Fault("NO_RESPONSE");
      }

      // 6. collect
      hooks.step("collect");
      return {
        html: waitOutcome.html,
        conversation: waitOutcome.conversation,
        modelUsed,
      };
    }
  }

  async close(): Promise<void> {
    if (this.closed) return;
    this.closed = true;
    await this.ctx.onClose();
  }
}
