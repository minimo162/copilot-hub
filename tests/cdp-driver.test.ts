import { test } from "node:test";
import assert from "node:assert/strict";
import { settingsSchema, type NoteCode, type TurnStep } from "@hub/contracts";
import type { TurnHooks } from "../apps/server/src/ports";
import { Fault } from "../apps/server/src/db/store";
import { defaultModelsConfig, defaultSelectorsConfig } from "../apps/server/src/cdp/config";
import {
  domClickNewChat,
  domClickSend,
  domClickStop,
  domClickTempChatOff,
  domFocusChatInput,
  domModelMenuStep,
  domReadChatInput,
  domReadFreshProbe,
  domReadReplyInfo,
  domReadScreenState,
  domReadWorkArea,
  domSetEditorCaret,
  domSetEditorCaretEnd,
  domVerifyOrigin,
  type ModelMenuStepArgs,
  type ReplyInfoResult,
  type ScreenStateResult,
} from "../apps/server/src/cdp/dom";
import { createCopilotDriver } from "../apps/server/src/cdp/driver";
import type { Target } from "../apps/server/src/cdp/client";
import type { WindowBounds } from "../apps/server/src/cdp/layout";
import type { BrowserTransport, Clock, PageTransport } from "../apps/server/src/cdp/transport";

class VirtualClock implements Clock {
  time = 1_000_000;
  now(): number {
    return this.time;
  }
  async sleep(ms: number): Promise<void> {
    this.time += Math.max(0, ms);
    await Promise.resolve();
  }
}

interface FakePageBehavior {
  url?: string;
  screenState?: (poll: number) => Partial<ScreenStateResult>;
  tempChat?: boolean;
  tempChatClearsOnReload?: boolean;
  tempChatClearsOnToggle?: boolean;
  inputCorrupt?: boolean;
  onSendClick?: (attempt: number) => "ok" | "throw_unknown" | "disabled";
  sendOutcomeAfterThrow?: "sent" | "unknown";
  replyScript: (state: {
    poll: number;
    elapsedSec: number;
    sendCount: number;
    lastPrompt: string;
    stopped: boolean;
  }) => Partial<ReplyInfoResult>;
  stopClearsGenerating?: boolean;
  initialUsers?: number;
  initialReplies?: number;
}

function createFakeEnvironment(
  clock: VirtualClock,
  behavior: FakePageBehavior,
) {
  let targets: Target[] = [
    {
      id: "orch-1",
      type: "page",
      url: behavior.url ?? "https://m365.cloud.microsoft/home?auth=2",
      webSocketDebuggerUrl: "ws://127.0.0.1:9222/devtools/page/orch-1",
    },
  ];
  let nextWorkerNum = 1;
  const createdWindows: Array<{ targetId: string; bounds: WindowBounds }> = [];
  const closedTargets: string[] = [];
  const sendTimestamps: number[] = [];
  const stats = {
    sendClicks: 0,
    stopClicks: 0,
    navigates: 0,
    newChatClicks: 0,
    tempOffClicks: 0,
    promptsSent: [] as string[],
  };

  interface PageState {
    screenPolls: number;
    tempOn: boolean;
    users: number;
    replies: number;
    editorText: string;
    sendCount: number;
    replyPoll: number;
    sendAtMs: number;
    lastPrompt: string;
    stoppedClicked: boolean;
  }
  const pageStates = new Map<string, PageState>();
  const getPageState = (id: string): PageState => {
    let st = pageStates.get(id);
    if (!st) {
      st = {
        screenPolls: 0,
        tempOn: behavior.tempChat ?? false,
        users: behavior.initialUsers ?? 0,
        replies: behavior.initialReplies ?? 0,
        editorText: "",
        sendCount: 0,
        replyPoll: 0,
        sendAtMs: clock.now(),
        lastPrompt: "",
        stoppedClicked: false,
      };
      pageStates.set(id, st);
    }
    return st;
  };

  const makePage = (targetId: string): PageTransport => {
    const st = getPageState(targetId);
    return {
      targetId,
      async call<T>(fn: (...args: never[]) => T | Promise<T>, ...args: unknown[]): Promise<T> {
        if (fn === (domReadWorkArea as unknown)) {
          return { left: 0, top: 0, width: 1600, height: 900 } as T;
        }
        if (fn === (domVerifyOrigin as unknown)) {
          return { ok: true, origin: "https://m365.cloud.microsoft" } as T;
        }
        if (fn === (domReadScreenState as unknown)) {
          st.screenPolls++;
          const ov = behavior.screenState?.(st.screenPolls) ?? {};
          const base: ScreenStateResult = {
            ready: true,
            originMatches: true,
            inputVisible: true,
            sendExists: true,
            attachExists: true,
            attachButtonExists: true,
            modelSwitcherExists: true,
            surface: "home",
            homeComposer: true,
            selector: "#m365-chat-editor-target-element",
            signinRequired: false,
            accountStatus: "ok",
            workModeOk: true,
            workModeAmbiguous: false,
            url: behavior.url ?? "https://m365.cloud.microsoft/home?auth=2",
            title: "Microsoft Copilot",
            ...ov,
          };
          return base as T;
        }
        if (fn === (domReadFreshProbe as unknown)) {
          return {
            url: behavior.url ?? "https://m365.cloud.microsoft/home",
            path: "/home",
            home: true,
            users: st.users,
            editorLen: st.editorText.trim().length,
            chips: 0,
            tempChat: st.tempOn,
            tempLabel: st.tempOn ? "一時的なチャット" : "",
            tempToggles: 1,
          } as T;
        }
        if (fn === (domClickTempChatOff as unknown)) {
          stats.tempOffClicks++;
          if (behavior.tempChatClearsOnToggle ?? true) {
            st.tempOn = false;
          }
          return { clicked: true, label: "一時的なチャット" } as T;
        }
        if (fn === (domClickNewChat as unknown)) {
          stats.newChatClicks++;
          st.users = 0;
          st.replies = 0;
          st.editorText = "";
          return { clicked: true, label: "新規", score: 1000, rejected: [] } as T;
        }
        if (fn === (domModelMenuStep as unknown)) {
          const step = args[0] as ModelMenuStepArgs;
          return {
            present: true,
            open: step.op === "open",
            animating: false,
            current: "Auto",
            items: [
              { label: "Auto", subText: "", testId: "", trigger: false, checked: true, disabled: false },
            ],
          } as T;
        }
        if (fn === (domFocusChatInput as unknown)) return { ok: true, sel: "#editor" } as T;
        if (fn === (domSetEditorCaret as unknown)) return { ok: true, moved: false } as T;
        if (fn === (domSetEditorCaretEnd as unknown)) return { ok: true } as T;
        if (fn === (domReadChatInput as unknown)) {
          return { found: true, text: st.editorText } as T;
        }
        if (fn === (domClickSend as unknown)) {
          stats.sendClicks++;
          const mode = behavior.onSendClick?.(stats.sendClicks) ?? "ok";
          if (mode === "disabled") {
            return { clicked: false, label: "", candidates: [] } as T;
          }
          if (mode === "throw_unknown") {
            if (behavior.sendOutcomeAfterThrow === "sent") {
              st.users++;
              st.editorText = "";
            } else {
              st.editorText = "partial";
            }
            throw new Error("CDP_TIMEOUT");
          }
          st.sendCount++;
          st.replyPoll = 0;
          st.stoppedClicked = false;
          st.sendAtMs = clock.now();
          sendTimestamps.push(st.sendAtMs);
          st.lastPrompt = st.editorText;
          stats.promptsSent.push(st.lastPrompt);
          st.users++;
          st.editorText = "";
          return { clicked: true, label: "送信", candidates: [] } as T;
        }
        if (fn === (domClickStop as unknown)) {
          stats.stopClicks++;
          st.stoppedClicked = true;
          return { clicked: true, label: "生成を停止" } as T;
        }
        if (fn === (domReadReplyInfo as unknown)) {
          st.replyPoll++;
          const elapsedSec = (clock.now() - st.sendAtMs) / 1000;
          const ov = behavior.replyScript({
            poll: st.replyPoll,
            elapsedSec,
            sendCount: st.sendCount,
            lastPrompt: st.lastPrompt,
            stopped: st.stoppedClicked,
          });
          const gen =
            st.stoppedClicked && (behavior.stopClearsGenerating ?? true)
              ? false
              : (ov.generating ?? false);
          const count = ov.count ?? st.replies;
          st.replies = Math.max(st.replies, count);
          const base: ReplyInfoResult = {
            panels: 0,
            progress: 0,
            progressLabel: "",
            activityLen: 0,
            activity: "0/0",
            text: "",
            answerHtml: "",
            copyReady: false,
            count,
            codes: [],
            limit: null,
            busy: null,
            limitIn: null,
            busyIn: null,
            url: "https://m365.cloud.microsoft/chat/conversation/aaaaaaaa-bbbb-cccc-dddd-eeeeeeeeeeee",
            conversation: "aaaaaaaa-bbbb-cccc-dddd-eeeeeeeeeeee",
            banner: null,
            bannerText: "",
            error: null,
            errorText: "",
            users: st.users,
            generating: gen,
            stopVisible: gen,
            streamingVisible: false,
            ...ov,
          };
          if (st.stoppedClicked && (behavior.stopClearsGenerating ?? true)) {
            base.generating = false;
            base.stopVisible = false;
          }
          return base as T;
        }
        throw new Error(`Unhandled page.call: ${fn.name}`);
      },
      async callObject(): Promise<string | undefined> {
        return undefined;
      },
      async command<T = Record<string, unknown>>(
        method: string,
        params: Record<string, unknown> = {},
      ): Promise<T> {
        if (method === "Emulation.setFocusEmulationEnabled") return {} as T;
        if (method === "Page.navigate") {
          stats.navigates++;
          st.users = 0;
          st.replies = 0;
          st.editorText = "";
          if (behavior.tempChatClearsOnReload) st.tempOn = false;
          return {} as T;
        }
        if (method === "Input.dispatchKeyEvent") {
          if (params.key === "Backspace") st.editorText = "";
          return {} as T;
        }
        if (method === "Input.insertText") {
          const text = typeof params.text === "string" ? params.text : "";
          st.editorText += behavior.inputCorrupt ? text.slice(0, Math.max(0, text.length - 2)) + "XX" : text;
          return {} as T;
        }
        throw new Error(`Unhandled command: ${method}`);
      },
      onEvent() {
        return () => {};
      },
      close() {},
    };
  };

  const transport: BrowserTransport = {
    async listTargets() {
      return targets;
    },
    async connectTarget(_s, target) {
      return makePage(target.id ?? "unknown");
    },
    async createTarget(_s, params) {
      const id = `worker-${nextWorkerNum++}`;
      targets = [
        ...targets,
        {
          id,
          type: "page",
          url: params.url,
          webSocketDebuggerUrl: `ws://127.0.0.1:9222/devtools/page/${id}`,
        },
      ];
      return id;
    },
    async getWindowForTarget(_s, targetId) {
      return Number(targetId.replace(/\D/g, "")) || 1;
    },
    async setWindowBounds(_s, windowId, bounds) {
      createdWindows.push({
        targetId: `worker-${windowId}`,
        bounds: {
          left: bounds.left,
          top: bounds.top,
          width: bounds.width,
          height: bounds.height,
        },
      });
    },
    async closeTarget(_s, targetId) {
      closedTargets.push(targetId);
      targets = targets.filter((t) => t.id !== targetId);
      return true;
    },
  };

  return {
    transport,
    stats,
    createdWindows,
    closedTargets,
    sendTimestamps,
    setUsers(n: number) {
      getPageState("orch-1").users = n;
    },
    setTargets(next: Target[]) {
      targets = next;
    },
  };
}

function makeHooks(cancelAt?: () => boolean) {
  const steps: TurnStep[] = [];
  const notes: NoteCode[] = [];
  const snapshots: string[] = [];
  const progresses: string[] = [];
  let sentCount = 0;
  const hooks: TurnHooks = {
    step: (s) => steps.push(s),
    note: (c) => notes.push(c),
    snapshot: (h) => snapshots.push(h),
    progress: (p) => progresses.push(p),
    sent: () => {
      sentCount++;
    },
    cancelled: () => cancelAt?.() ?? false,
  };
  return { hooks, steps, notes, snapshots, progresses, get sentCount() { return sentCount; } };
}

const baseSettings = settingsSchema.parse({ account: "owner@example.invalid" });

test("オーケストレーター：turn1(新規)→turn2(同一会話継続)の6段進行と skipAttachments、発言数不一致検知", async () => {
  const clock = new VirtualClock();
  const env = createFakeEnvironment(clock, {
    replyScript: ({ poll, sendCount }) => ({
      count: sendCount,
      generating: poll < 2,
      copyReady: poll >= 2,
      text: `応答#${sendCount}`,
      answerHtml: `<p>応答#${sendCount}</p>`,
      progressLabel: poll === 1 ? "12s 間の推論" : "",
      panels: poll === 1 ? 1 : 0,
      activityLen: poll === 1 ? 30 : 0,
    }),
  });
  const driver = createCopilotDriver({
    settings: () => baseSettings,
    configDir: process.cwd() + "/config",
    transport: env.transport,
    clock,
    selectors: defaultSelectorsConfig(),
    modelsConfig: defaultModelsConfig(),
  });

  const session = await driver.open("orchestrator", 0, 1);
  const h1 = makeHooks();
  const r1 = await session.turn(
    {
      prompt: "計画を作って",
      model: "auto",
      attachments: [{ name: "skip.txt", path: "C:/skip.txt" }],
      expectedTurnIndex: 1,
      skipAttachments: true,
    },
    h1.hooks,
  );
  assert.deepEqual(h1.steps, ["launch", "model", "attach", "send", "generate", "collect"]);
  assert.equal(h1.sentCount, 1);
  assert.deepEqual(h1.progresses, ["12s 間の推論"]);
  assert.equal(r1.html, "<p>応答#1</p>");
  assert.equal(r1.modelUsed, "auto");
  assert.equal(env.stats.newChatClicks, 0, "空 /home は already_fresh でクリックしない");

  // turn2: 同じ会話で継続（発言数 1 を確認）
  const h2 = makeHooks();
  const r2 = await session.turn(
    { prompt: "統合して", model: "auto", attachments: [], expectedTurnIndex: 2 },
    h2.hooks,
  );
  assert.equal(r2.html, "<p>応答#2</p>");
  assert.equal(env.stats.newChatClicks, 0);

  // turn3 で発言数がずれていれば CONVERSATION_MISMATCH
  env.setUsers(99);
  await assert.rejects(
    session.turn(
      { prompt: "ずれ確認", model: "auto", attachments: [], expectedTurnIndex: 3 },
      makeHooks().hooks,
    ),
    { code: "CONVERSATION_MISMATCH" },
  );
  await session.close();
});

test("進捗検知中は 165 秒初動無応答打ち切りが発動しない", async () => {
  const clock = new VirtualClock();
  const env = createFakeEnvironment(clock, {
    replyScript: ({ elapsedSec, sendCount }) => {
      if (elapsedSec < 220) {
        return {
          count: 0,
          generating: false,
          panels: 1,
          progress: 1,
          activityLen: 42,
          progressLabel: "コーディングと実行",
        };
      }
      return {
        count: sendCount,
        generating: false,
        copyReady: true,
        text: "完了",
        answerHtml: "<p>完了</p>",
      };
    },
  });
  const driver = createCopilotDriver({
    settings: () => baseSettings,
    configDir: process.cwd() + "/config",
    transport: env.transport,
    clock,
    selectors: defaultSelectorsConfig(),
    modelsConfig: defaultModelsConfig(),
  });
  const session = await driver.open("orchestrator", 0, 1);
  const h = makeHooks();
  const res = await session.turn(
    { prompt: "長めの分析", model: "auto", attachments: [], expectedTurnIndex: 1 },
    h.hooks,
  );
  assert.equal(res.html, "<p>完了</p>");
  assert.ok(h.progresses.includes("コーディングと実行"));
  assert.equal(h.notes.length, 0);
  await session.close();
});

test("初動無応答 165 秒（gen=false・進捗 0）→ 新規会話で 1 回再送 → 再失敗で Fault('NO_RESPONSE')", async () => {
  const clock = new VirtualClock();
  const env = createFakeEnvironment(clock, {
    replyScript: () => ({
      count: 0,
      generating: false,
      panels: 0,
      activityLen: 0,
      text: "",
    }),
  });
  const driver = createCopilotDriver({
    settings: () => baseSettings,
    configDir: process.cwd() + "/config",
    transport: env.transport,
    clock,
    selectors: defaultSelectorsConfig(),
    modelsConfig: defaultModelsConfig(),
  });
  const session = await driver.open("orchestrator", 0, 1);
  const h = makeHooks();
  await assert.rejects(
    session.turn(
      { prompt: "無応答テスト", model: "auto", attachments: [], expectedTurnIndex: 1 },
      h.hooks,
    ),
    { code: "NO_RESPONSE" },
  );
  assert.deepEqual(h.notes, ["RESENT_NO_RESPONSE"]);
  assert.equal(env.stats.sendClicks, 2);
  await session.close();
});

test("送信成否不明：再クリックせず会話破棄→1 回再送（RESENT_SEND_UNKNOWN）", async () => {
  const clock = new VirtualClock();
  const env = createFakeEnvironment(clock, {
    onSendClick: (attempt) => (attempt === 1 ? "throw_unknown" : "ok"),
    sendOutcomeAfterThrow: "unknown",
    replyScript: ({ sendCount }) => ({
      count: sendCount,
      generating: false,
      copyReady: true,
      text: "再送成功",
      answerHtml: "<p>再送成功</p>",
    }),
  });
  const driver = createCopilotDriver({
    settings: () => baseSettings,
    configDir: process.cwd() + "/config",
    transport: env.transport,
    clock,
    selectors: defaultSelectorsConfig(),
    modelsConfig: defaultModelsConfig(),
  });
  const session = await driver.open("orchestrator", 0, 1);
  const h = makeHooks();
  const res = await session.turn(
    { prompt: "送信不明テスト", model: "auto", attachments: [], expectedTurnIndex: 1 },
    h.hooks,
  );
  assert.equal(res.html, "<p>再送成功</p>");
  assert.deepEqual(h.notes, ["RESENT_SEND_UNKNOWN"]);
  assert.equal(env.stats.navigates, 1, "再クリックせずページ入れ直しで新規会話へ移る");
  assert.equal(env.stats.sendClicks, 2);
  await session.close();
});

test("Lexical 不一致時は送信ボタンをクリックせず Fault('INPUT_MISMATCH')", async () => {
  const clock = new VirtualClock();
  const env = createFakeEnvironment(clock, {
    inputCorrupt: true,
    replyScript: () => ({ count: 0 }),
  });
  const driver = createCopilotDriver({
    settings: () => baseSettings,
    configDir: process.cwd() + "/config",
    transport: env.transport,
    clock,
    selectors: defaultSelectorsConfig(),
    modelsConfig: defaultModelsConfig(),
  });
  const session = await driver.open("orchestrator", 0, 1);
  await assert.rejects(
    session.turn(
      { prompt: "厳密一致テスト本文", model: "auto", attachments: [], expectedTurnIndex: 1 },
      makeHooks().hooks,
    ),
    { code: "INPUT_MISMATCH" },
  );
  assert.equal(env.stats.sendClicks, 0);
  await session.close();
});

test("一時的なチャット ON：開き直し→トグル解除不可なら Fault('TEMP_CHAT_ON')", async () => {
  const clock = new VirtualClock();
  const env = createFakeEnvironment(clock, {
    tempChat: true,
    tempChatClearsOnReload: false,
    tempChatClearsOnToggle: false,
    replyScript: () => ({ count: 0 }),
  });
  const driver = createCopilotDriver({
    settings: () => baseSettings,
    configDir: process.cwd() + "/config",
    transport: env.transport,
    clock,
    selectors: defaultSelectorsConfig(),
    modelsConfig: defaultModelsConfig(),
  });
  const session = await driver.open("orchestrator", 0, 1);
  await assert.rejects(
    session.turn(
      { prompt: "tempテスト", model: "auto", attachments: [], expectedTurnIndex: 1 },
      makeHooks().hooks,
    ),
    { code: "TEMP_CHAT_ON" },
  );
  assert.ok(env.stats.navigates >= 1);
  assert.ok(env.stats.tempOffClicks >= 1);
  await session.close();
});

test("サインイン切れ：75 秒待機超過で Fault('SIGNIN_REQUIRED')、75 秒以内復帰なら続行", async () => {
  // タイムアウトケース
  const clock1 = new VirtualClock();
  const env1 = createFakeEnvironment(clock1, {
    screenState: () => ({
      ready: false,
      inputVisible: false,
      signinRequired: true,
      url: "https://login.microsoftonline.com/common/oauth2",
    }),
    replyScript: () => ({ count: 0 }),
  });
  const d1 = createCopilotDriver({
    settings: () => baseSettings,
    configDir: process.cwd() + "/config",
    transport: env1.transport,
    clock: clock1,
    selectors: defaultSelectorsConfig(),
    modelsConfig: defaultModelsConfig(),
  });
  const s1 = await d1.open("orchestrator", 0, 1);
  const start1 = clock1.now();
  await assert.rejects(
    s1.turn({ prompt: "hello", model: "auto", attachments: [], expectedTurnIndex: 1 }, makeHooks().hooks),
    { code: "SIGNIN_REQUIRED" },
  );
  assert.ok(clock1.now() - start1 >= 75_000);
  await s1.close();

  // 30 秒で自動サインイン復帰ケース
  const clock2 = new VirtualClock();
  const start2 = clock2.now();
  const env2 = createFakeEnvironment(clock2, {
    screenState: () =>
      clock2.now() - start2 < 30_000
        ? { ready: false, inputVisible: false, signinRequired: true, url: "https://login.microsoftonline.com/auth" }
        : { ready: true, inputVisible: true, signinRequired: false },
    replyScript: ({ sendCount }) => ({
      count: sendCount,
      generating: false,
      copyReady: true,
      text: "サインイン復帰後応答",
      answerHtml: "<p>サインイン復帰後応答</p>",
    }),
  });
  const d2 = createCopilotDriver({
    settings: () => baseSettings,
    configDir: process.cwd() + "/config",
    transport: env2.transport,
    clock: clock2,
    selectors: defaultSelectorsConfig(),
    modelsConfig: defaultModelsConfig(),
  });
  const s2 = await d2.open("orchestrator", 0, 1);
  const res = await s2.turn(
    { prompt: "復帰テスト", model: "auto", attachments: [], expectedTurnIndex: 1 },
    makeHooks().hooks,
  );
  assert.equal(res.html, "<p>サインイン復帰後応答</p>");
  await s2.close();
});

test("混雑（too many requests）：待機して『続けて』最大 3 回、4 回目で Fault('COPILOT_BUSY')", async () => {
  const clock = new VirtualClock();
  const env = createFakeEnvironment(clock, {
    replyScript: ({ sendCount }) => ({
      count: sendCount,
      generating: false,
      text: "Too many requests. Please try again later.",
      busy: "too many requests",
      busyIn: "reply",
    }),
  });
  const driver = createCopilotDriver({
    settings: () => baseSettings,
    configDir: process.cwd() + "/config",
    transport: env.transport,
    clock,
    selectors: defaultSelectorsConfig(),
    modelsConfig: defaultModelsConfig(),
  });
  const session = await driver.open("orchestrator", 0, 1);
  const h = makeHooks();
  await assert.rejects(
    session.turn(
      { prompt: "混雑テスト", model: "auto", attachments: [], expectedTurnIndex: 1 },
      h.hooks,
    ),
    { code: "COPILOT_BUSY" },
  );
  assert.equal(h.notes.filter((n) => n === "BUSY_RETRIED").length, 3);
  assert.deepEqual(env.stats.promptsSent, ["混雑テスト", "続けて", "続けて", "続けて"]);
  await session.close();
});

test("cancel で生成中に停止ボタン→停止確認→Fault('CANCELLED')、停止不能時は STOP_UNCONFIRMED", async () => {
  const clock1 = new VirtualClock();
  let shouldCancel = false;
  const env1 = createFakeEnvironment(clock1, {
    stopClearsGenerating: true,
    replyScript: ({ poll, sendCount }) => {
      if (sendCount >= 1 && poll >= 2) shouldCancel = true;
      return { count: sendCount, generating: sendCount >= 1, text: sendCount >= 1 ? "途中..." : "" };
    },
  });
  const d1 = createCopilotDriver({
    settings: () => baseSettings,
    configDir: process.cwd() + "/config",
    transport: env1.transport,
    clock: clock1,
    selectors: defaultSelectorsConfig(),
    modelsConfig: defaultModelsConfig(),
  });
  const s1 = await d1.open("orchestrator", 0, 1);
  await assert.rejects(
    s1.turn(
      { prompt: "中止テスト", model: "auto", attachments: [], expectedTurnIndex: 1 },
      makeHooks(() => shouldCancel).hooks,
    ),
    { code: "CANCELLED" },
  );
  assert.equal(env1.stats.stopClicks, 1);
  await s1.close();

  // 停止ボタン後も generating が消えない場合は STOP_UNCONFIRMED
  const clock2 = new VirtualClock();
  let cancel2 = false;
  const env2 = createFakeEnvironment(clock2, {
    stopClearsGenerating: false,
    replyScript: ({ poll, sendCount }) => {
      if (sendCount >= 1 && poll >= 1) cancel2 = true;
      return { count: sendCount, generating: sendCount >= 1, text: sendCount >= 1 ? "止まらない" : "" };
    },
  });
  const d2 = createCopilotDriver({
    settings: () => baseSettings,
    configDir: process.cwd() + "/config",
    transport: env2.transport,
    clock: clock2,
    selectors: defaultSelectorsConfig(),
    modelsConfig: defaultModelsConfig(),
  });
  const s2 = await d2.open("orchestrator", 0, 1);
  await assert.rejects(
    s2.turn(
      { prompt: "停止失敗テスト", model: "auto", attachments: [], expectedTurnIndex: 1 },
      makeHooks(() => cancel2).hooks,
    ),
    { code: "STOP_UNCONFIRMED" },
  );
  await s2.close();
});

test("ワーカー並列ウィンドウ配置・個別 close・closeAllWorkers 回収数・全セッション共通 minSendIntervalMs・status()", async () => {
  const clock = new VirtualClock();
  const env = createFakeEnvironment(clock, {
    replyScript: ({ sendCount }) => ({
      count: sendCount,
      generating: false,
      copyReady: true,
      text: "ok",
      answerHtml: "<p>ok</p>",
    }),
  });
  const statuses: string[] = [];
  const driver = createCopilotDriver({
    settings: () => baseSettings,
    configDir: process.cwd() + "/config",
    onStatus: (s) => statuses.push(s.state),
    transport: env.transport,
    clock,
    selectors: { ...defaultSelectorsConfig(), minSendIntervalMs: 3000 },
    modelsConfig: defaultModelsConfig(),
  });

  const stReady = await driver.status();
  assert.equal(stReady.state, "ready");

  // 3 ワーカーを別ウィンドウで開きタイル配置を確認
  const w0 = await driver.open("worker", 0, 3);
  const w1 = await driver.open("worker", 1, 3);
  const w2 = await driver.open("worker", 2, 3);
  assert.equal(env.createdWindows.length, 3);
  for (let i = 0; i < 3; i++) {
    for (let j = i + 1; j < 3; j++) {
      const a = env.createdWindows[i].bounds;
      const b = env.createdWindows[j].bounds;
      const overlap =
        a.left < b.left + b.width &&
        b.left < a.left + a.width &&
        a.top < b.top + b.height &&
        b.top < a.top + a.height;
      assert.equal(overlap, false);
    }
  }

  // 全セッション共通 minSendIntervalMs (3000ms) の検証
  await Promise.all([
    w0.turn({ prompt: "w0", model: "auto", attachments: [], expectedTurnIndex: 1 }, makeHooks().hooks),
    w1.turn({ prompt: "w1", model: "auto", attachments: [], expectedTurnIndex: 1 }, makeHooks().hooks),
  ]);
  assert.equal(env.sendTimestamps.length, 2);
  assert.ok(env.sendTimestamps[1] - env.sendTimestamps[0] >= 3000);

  // w0 だけ個別 close、残り w1・w2 を closeAllWorkers で回収（回収数 = 2）
  await w0.close();
  await w0.close(); // 冪等
  assert.equal(env.closedTargets.length, 1);

  const reclaimed = await driver.closeAllWorkers();
  assert.equal(reclaimed, 2);
  assert.equal(env.closedTargets.length, 3);
  assert.equal(await driver.closeAllWorkers(), 0);

  // status() オフライン・プロファイル不一致
  const offlineDriver = createCopilotDriver({
    settings: () => baseSettings,
    configDir: process.cwd() + "/config",
    transport: {
      ...env.transport,
      async listTargets() {
        throw new Fault("CDP_PROFILE_MISMATCH");
      },
    },
    clock,
    selectors: defaultSelectorsConfig(),
    modelsConfig: defaultModelsConfig(),
  });
  assert.equal((await offlineDriver.status()).state, "profile_mismatch");
  assert.ok(statuses.includes("ready"));
  void w2;
});

test("読み込み前（about:blank・readyState未完了・非Copilot面）は connecting 扱いとし work_mode_required/account_mismatch を出さない", async () => {
  const clock = new VirtualClock();
  const states: Array<Partial<ScreenStateResult>> = [
    { ready: false, url: "about:blank", workModeOk: false, accountStatus: "pending" },
    { ready: false, url: "edge://newtab/", workModeOk: false, accountStatus: "pending" },
    {
      ready: false,
      url: "https://m365.cloud.microsoft/chat",
      readyState: "loading",
      workModeOk: false,
      accountStatus: "mismatch",
    },
    {
      ready: false,
      url: "https://www.office.com/sso-hop",
      originMatches: false,
      readyState: "complete",
      workModeOk: false,
      accountStatus: "mismatch",
    },
    {
      ready: true,
      url: "https://m365.cloud.microsoft/chat",
      originMatches: true,
      readyState: "complete",
      workModeOk: true,
      accountStatus: "ok",
    },
  ];
  let idx = 0;
  const env = createFakeEnvironment(clock, {
    screenState: () => states[Math.min(idx++, states.length - 1)],
    replyScript: ({ sendCount }) => ({
      count: sendCount,
      generating: false,
      copyReady: true,
      text: "読み込み完了後の応答",
      answerHtml: "<p>読み込み完了後の応答</p>",
    }),
  });
  const driver = createCopilotDriver({
    settings: () => baseSettings,
    configDir: process.cwd() + "/config",
    transport: env.transport,
    clock,
    selectors: defaultSelectorsConfig(),
    modelsConfig: defaultModelsConfig(),
  });

  // 最初の 4 状態はいずれも connecting（work_mode_required や account_mismatch にならない）
  for (let i = 0; i < 4; i++) {
    const st = await driver.status();
    assert.equal(st.state, "connecting", `poll #${i} should be connecting`);
  }
  // 5 回目で ready
  assert.equal((await driver.status()).state, "ready");

  // launch ゲートも読み込み途中の状態を経由してそのまま通る
  idx = 0;
  const session = await driver.open("orchestrator", 0, 1);
  const res = await session.turn(
    { prompt: "起動直後テスト", model: "auto", attachments: [], expectedTurnIndex: 1 },
    makeHooks().hooks,
  );
  assert.equal(res.html, "<p>読み込み完了後の応答</p>");
  await session.close();
});

test("personal モード＋account 空＋m365→copilot.cloud 転送タブで ready・ターン完走", async () => {
  const clock = new VirtualClock();
  const redirectedUrl =
    "https://copilot.cloud.microsoft/chat?es=SSR&redirfrom=userTypeCookie&redirfrom=mcmToCcm";
  const personalSettings = settingsSchema.parse({
    automation: true,
    accountKind: "personal",
    account: "",
    copilotUrl: "https://m365.cloud.microsoft/chat",
  });
  const env = createFakeEnvironment(clock, {
    url: redirectedUrl,
    screenState: () => ({
      ready: true,
      originMatches: true,
      readyState: "complete",
      accountStatus: "skip",
      workModeOk: true,
      workModeAmbiguous: false,
      url: redirectedUrl,
    }),
    replyScript: ({ sendCount }) => ({
      count: sendCount,
      generating: false,
      copyReady: true,
      url: "https://copilot.cloud.microsoft/chat/conversation/4c510778-c225-48e6-8acd-4c76412b6ca9",
      conversation: "4c510778-c225-48e6-8acd-4c76412b6ca9",
      text: "個人面の応答",
      answerHtml: "<p>個人面の応答</p>",
    }),
  });

  const driver = createCopilotDriver({
    settings: () => personalSettings,
    configDir: process.cwd() + "/config",
    transport: env.transport,
    clock,
    selectors: defaultSelectorsConfig(),
    modelsConfig: defaultModelsConfig(),
  });

  // account 空でも SETUP_REQUIRED にならず、m365→copilot.cloud 転送タブを検出して ready
  const st = await driver.status();
  assert.equal(st.state, "ready");
  assert.equal(st.target, redirectedUrl);

  const session = await driver.open("orchestrator", 0, 1);
  const res = await session.turn(
    { prompt: "個人面テスト", model: "auto", attachments: [], expectedTurnIndex: 1 },
    makeHooks().hooks,
  );
  assert.equal(res.html, "<p>個人面の応答</p>");
  assert.equal(res.conversation, "4c510778-c225-48e6-8acd-4c76412b6ca9");
  await session.close();
});

test("work モード：入力欄未表示（!ready）でも complete 後の account_mismatch／work_mode_required を返し、readyState 未完了でも ready 画面は遅延しない", async () => {
  const clock = new VirtualClock();
  const states: Array<Partial<ScreenStateResult>> = [
    // 1) complete 済み・入力欄なし・アカウント不一致 → account_mismatch
    {
      ready: false,
      inputVisible: false,
      url: "https://m365.cloud.microsoft/chat",
      originMatches: true,
      readyState: "complete",
      accountStatus: "mismatch",
      workModeOk: true,
    },
    // 2) complete 済み・入力欄なし・職場モード未選択 → work_mode_required
    {
      ready: false,
      inputVisible: false,
      url: "https://m365.cloud.microsoft/chat",
      originMatches: true,
      readyState: "complete",
      accountStatus: "ok",
      workModeOk: false,
    },
    // 3) readyState=interactive だが入力欄あり＋照合OK → 遅延せず即 ready
    {
      ready: true,
      inputVisible: true,
      url: "https://m365.cloud.microsoft/chat",
      originMatches: true,
      readyState: "interactive",
      accountStatus: "ok",
      workModeOk: true,
    },
  ];
  let idx = 0;
  const env = createFakeEnvironment(clock, {
    screenState: () => states[Math.min(idx++, states.length - 1)],
    replyScript: ({ sendCount }) => ({
      count: sendCount,
      generating: false,
      copyReady: true,
      text: "interactiveのまま即完了",
      answerHtml: "<p>interactiveのまま即完了</p>",
    }),
  });
  const driver = createCopilotDriver({
    settings: () => baseSettings,
    configDir: process.cwd() + "/config",
    transport: env.transport,
    clock,
    selectors: defaultSelectorsConfig(),
    modelsConfig: defaultModelsConfig(),
  });

  assert.equal((await driver.status()).state, "account_mismatch");
  assert.equal((await driver.status()).state, "work_mode_required");
  assert.equal((await driver.status()).state, "ready");

  // waitScreenReady も readyState=interactive のまま即通過（60秒待って UNKNOWN_DOM にならない）
  const start = clock.now();
  const session = await driver.open("orchestrator", 0, 1);
  const res = await session.turn(
    { prompt: "interactive ready テスト", model: "auto", attachments: [], expectedTurnIndex: 1 },
    makeHooks().hooks,
  );
  assert.equal(res.html, "<p>interactiveのまま即完了</p>");
  assert.ok(clock.now() - start < 10_000);
  await session.close();
});

test("personal モード＋account 指定あり：照合要素が見つからない間は pending（connecting）のままタイムアウトで ACCOUNT_MISMATCH", async () => {
  const clock = new VirtualClock();
  const personalWithAccount = settingsSchema.parse({
    automation: true,
    accountKind: "personal",
    account: "user@example.invalid",
    copilotUrl: "https://m365.cloud.microsoft/chat",
  });
  const env = createFakeEnvironment(clock, {
    url: "https://copilot.cloud.microsoft/chat",
    screenState: () => ({
      ready: true,
      originMatches: true,
      readyState: "complete",
      accountStatus: "pending",
      workModeOk: true,
      workModeAmbiguous: false,
      url: "https://copilot.cloud.microsoft/chat",
    }),
    replyScript: () => ({ count: 0 }),
  });
  const driver = createCopilotDriver({
    settings: () => personalWithAccount,
    configDir: process.cwd() + "/config",
    transport: env.transport,
    clock,
    selectors: defaultSelectorsConfig(),
    modelsConfig: defaultModelsConfig(),
  });

  assert.equal((await driver.status()).state, "connecting");
  const session = await driver.open("orchestrator", 0, 1);
  await assert.rejects(
    session.turn(
      { prompt: "照合待ちタイムアウト", model: "auto", attachments: [], expectedTurnIndex: 1 },
      makeHooks().hooks,
    ),
    { code: "ACCOUNT_MISMATCH" },
  );
  await session.close();
});

test("status() の並行実行：遅れて完了した古い評価が onStatus と重複抑止キーを汚さない", async () => {
  const clock = new VirtualClock();
  const workEmptyAccount = settingsSchema.parse({
    automation: true,
    accountKind: "work",
    account: "",
    copilotUrl: "https://m365.cloud.microsoft/chat",
  });
  const personalReady = settingsSchema.parse({
    automation: true,
    accountKind: "personal",
    account: "",
    copilotUrl: "https://m365.cloud.microsoft/chat",
  });
  let currentSettings = workEmptyAccount;
  const env = createFakeEnvironment(clock, {
    url: "https://copilot.cloud.microsoft/chat",
    screenState: () => ({
      ready: true,
      originMatches: true,
      readyState: "complete",
      accountStatus: "skip",
      workModeOk: true,
      workModeAmbiguous: false,
      url: "https://copilot.cloud.microsoft/chat",
    }),
    replyScript: () => ({ count: 0 }),
  });

  let releaseFirstTargets!: () => void;
  let listCalls = 0;
  const emitted: string[] = [];
  const driver = createCopilotDriver({
    settings: () => currentSettings,
    configDir: process.cwd() + "/config",
    onStatus: (s) => emitted.push(s.state),
    transport: {
      ...env.transport,
      async listTargets(settings) {
        listCalls++;
        if (listCalls === 1) {
          await new Promise<void>((resolve) => {
            releaseFirstTargets = resolve;
          });
        }
        return env.transport.listTargets(settings);
      },
    },
    clock,
    selectors: defaultSelectorsConfig(),
    modelsConfig: defaultModelsConfig(),
  });

  // 1 回目（work + account 空 -> error）を開始した直後に 2 回目（personal -> ready）を実行
  const firstPromise = driver.status();
  currentSettings = personalReady;
  const second = await driver.status();
  assert.equal(second.state, "ready");
  assert.deepEqual(emitted, ["ready"]);

  // 1 回目が遅れて完了しても onStatus は発火せず、重複抑止キーも "ready" のまま
  releaseFirstTargets();
  const first = await firstPromise;
  assert.equal(first.state, "error");
  assert.deepEqual(emitted, ["ready"]);

  // 後続の正当な error 遷移は重複抑止キーに邪魔されず onStatus に届く
  currentSettings = workEmptyAccount;
  const third = await driver.status();
  assert.equal(third.state, "error");
  assert.deepEqual(emitted, ["ready", "error"]);
});
