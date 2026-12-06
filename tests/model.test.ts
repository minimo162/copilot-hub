import { test } from "node:test";
import assert from "node:assert/strict";
import { settingsSchema, type NoteCode } from "@hub/contracts";
import type { TurnHooks } from "../apps/server/src/ports";
import {
  defaultModelsConfig,
  defaultSelectorsConfig,
  loadModelsConfig,
} from "../apps/server/src/cdp/config";
import {
  domClickNewChat,
  domClickSend,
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
  type ModelMenuItem,
  type ModelMenuStepArgs,
  type ReplyInfoResult,
  type ScreenStateResult,
} from "../apps/server/src/cdp/dom";
import { createCopilotDriver } from "../apps/server/src/cdp/driver";
import {
  bannerNamesModel,
  getLimitedModelName,
  getModelIdentity,
  getModelVersionTuple,
  matchModelLabel,
  ModelExhaustionTracker,
  selectModelCandidates,
  type ModelInventoryItem,
} from "../apps/server/src/cdp/models";
import type { Target } from "../apps/server/src/cdp/client";
import type { BrowserTransport, Clock, PageTransport } from "../apps/server/src/cdp/transport";

class VirtualClock implements Clock {
  time = 500_000;
  now(): number {
    return this.time;
  }
  async sleep(ms: number): Promise<void> {
    this.time += Math.max(0, ms);
    await Promise.resolve();
  }
}

test("モデル純関数：バージョン比較・ラベル照合・上限バナーモデル名判定・候補優先順", () => {
  assert.ok(getModelVersionTuple("GPT-5.10") > getModelVersionTuple("GPT-5.2"));
  assert.equal(getModelVersionTuple("Microsoft 365 GPT-5.2"), getModelVersionTuple("GPT 5.2"));
  assert.equal(getModelIdentity({ label: "Opus 4.5", branch: ["Claude"] }), "Opus 4.5");
  assert.equal(getModelIdentity({ label: "Pro", branch: ["GPT"] }), "GPT / Pro");

  const inv: ModelInventoryItem[] = [
    { label: "Claude Opus 4.5", subText: "", disabled: false, checked: false, branch: ["Claude"] },
    { label: "Claude Sonnet 4.5", subText: "", disabled: false, checked: false, branch: ["Claude"] },
    { label: "GPT-5.2", subText: "", disabled: false, checked: false, branch: [] },
    { label: "GPT-5.2 Quick", subText: "", disabled: false, checked: false, branch: [] },
    { label: "Auto", subText: "", disabled: false, checked: true, branch: [] },
  ];

  // 省略表記・ベンダー接頭辞省略・別ファミリー非一致
  assert.equal(matchModelLabel("Claude Opus 4.5", "Claude Opus 4.5", inv), true);
  assert.equal(matchModelLabel("Claude Opus…", "Claude Opus 4.5", inv), true);
  assert.equal(matchModelLabel("Opus 4.5", "Claude Opus 4.5", inv), true);
  assert.equal(matchModelLabel("Claude Sonnet 4.5", "Claude Opus 4.5", inv), false);

  // 上限バナーモデル名抽出・照合
  const jaBanner =
    "今週の Claude Opus 4.5 アクセスを使用しました。現在、Auto を使用しています。";
  assert.equal(getLimitedModelName("", jaBanner), "Claude Opus 4.5");
  assert.equal(bannerNamesModel(jaBanner, ["Claude Opus 4.5"]), true);
  assert.equal(bannerNamesModel(jaBanner, ["GPT-5.2"]), false);
  assert.equal(
    bannerNamesModel("You used all of your GPT-5.2 access for the week", ["GPT-5.2"]),
    true,
  );

  // 候補抽出：GPT は通常版 > Pro > Thinking > Quick、使い切りは除外
  const tracker = new ModelExhaustionTracker();
  const gptCands = selectModelCandidates(inv, ["gpt:latest"], tracker);
  assert.equal(gptCands[0].label, "GPT-5.2");
  assert.equal(gptCands[1].label, "GPT-5.2 Quick");

  const opusCands = selectModelCandidates(inv, ["claude:opus"], tracker);
  assert.equal(opusCands.length, 1);
  assert.equal(opusCands[0].label, "Claude Opus 4.5");

  tracker.markExhausted("opus", "Claude Opus 4.5", "Claude Opus 4.5");
  assert.equal(selectModelCandidates(inv, ["claude:opus"], tracker).length, 0);
  assert.deepEqual(tracker.exhausted(), ["opus"]);

  // config/models.json が読み込めて 4 キー揃っていること
  const cfg = loadModelsConfig(process.cwd() + "/config");
  assert.ok(cfg.models.opus.candidates.length > 0);
  assert.ok(cfg.models.sonnet.candidates.length > 0);
  assert.ok(cfg.models.gpt.candidates.length > 0);
  assert.ok(cfg.models.auto.candidates.length > 0);
});

interface ModelDriverScenario {
  topMenu: ModelMenuItem[];
  submenus?: Record<string, ModelMenuItem[]>;
  initialCurrent?: string;
  onReply: (ctx: {
    selectedCurrent: string;
    sendCount: number;
    elapsedSec: number;
    poll: number;
  }) => Partial<ReplyInfoResult>;
}

function createModelTestDriver(clock: VirtualClock, scenario: ModelDriverScenario) {
  let targets: Target[] = [
    {
      id: "main-1",
      type: "page",
      url: "https://m365.cloud.microsoft/home",
      webSocketDebuggerUrl: "ws://127.0.0.1:9222/devtools/page/main-1",
    },
  ];
  let workerSeq = 1;
  let sendCount = 0;

  const makePage = (targetId: string): PageTransport => {
    let menuOpen = false;
    let current = scenario.initialCurrent ?? "Auto";
    let activeBranch: string | null = null;
    let editorText = "";
    let users = 0;
    let replies = 0;
    let pageSendCount = 0;
    let poll = 0;
    let sendAt = clock.now();

    const currentMenuItems = (): ModelMenuItem[] => {
      if (!menuOpen) return [];
      const base =
        activeBranch && scenario.submenus?.[activeBranch]
          ? scenario.submenus[activeBranch]
          : scenario.topMenu;
      return base.map((x) => ({
        ...x,
        checked: !x.trigger && x.label === current,
      }));
    };

    return {
      targetId,
      async call<T>(fn: (...args: never[]) => T | Promise<T>, ...args: unknown[]): Promise<T> {
        if (fn === (domReadWorkArea as unknown)) {
          return { left: 0, top: 0, width: 1280, height: 720 } as T;
        }
        if (fn === (domVerifyOrigin as unknown)) {
          return { ok: true, origin: "https://m365.cloud.microsoft" } as T;
        }
        if (fn === (domReadScreenState as unknown)) {
          const st: ScreenStateResult = {
            ready: true,
            originMatches: true,
            inputVisible: true,
            sendExists: true,
            attachExists: true,
            attachButtonExists: true,
            modelSwitcherExists: true,
            surface: "home",
            homeComposer: true,
            selector: "#editor",
            signinRequired: false,
            accountStatus: "ok",
            workModeOk: true,
            workModeAmbiguous: false,
            url: "https://m365.cloud.microsoft/home",
            title: "Microsoft Copilot",
          };
          return st as T;
        }
        if (fn === (domReadFreshProbe as unknown)) {
          return {
            url: "https://m365.cloud.microsoft/home",
            path: "/home",
            home: true,
            users,
            editorLen: editorText.length,
            chips: 0,
            tempChat: false,
            tempLabel: "",
            tempToggles: 0,
          } as T;
        }
        if (fn === (domClickNewChat as unknown)) {
          users = 0;
          replies = 0;
          editorText = "";
          return { clicked: true, label: "新規", score: 1000, rejected: [] } as T;
        }
        if (fn === (domModelMenuStep as unknown)) {
          const step = args[0] as ModelMenuStepArgs;
          if (step.op === "open") {
            menuOpen = true;
            activeBranch = null;
          } else if (step.op === "escape" || step.op === "toggleClose") {
            menuOpen = false;
            activeBranch = null;
          } else if (step.op === "pick" || step.op === "right" || step.op === "enter") {
            const hit = currentMenuItems().find((x) => x.label === step.label && !x.disabled);
            if (hit) {
              if (hit.trigger) {
                activeBranch = hit.label;
              } else {
                current = hit.label;
                menuOpen = false;
                activeBranch = null;
              }
            }
          }
          return {
            present: true,
            open: menuOpen,
            animating: false,
            current,
            items: currentMenuItems(),
          } as T;
        }
        if (fn === (domFocusChatInput as unknown)) return { ok: true, sel: "#editor" } as T;
        if (fn === (domSetEditorCaret as unknown)) return { ok: true, moved: false } as T;
        if (fn === (domSetEditorCaretEnd as unknown)) return { ok: true } as T;
        if (fn === (domReadChatInput as unknown)) return { found: true, text: editorText } as T;
        if (fn === (domClickSend as unknown)) {
          sendCount++;
          pageSendCount++;
          poll = 0;
          sendAt = clock.now();
          users++;
          editorText = "";
          return { clicked: true, label: "送信", candidates: [] } as T;
        }
        if (fn === (domReadReplyInfo as unknown)) {
          poll++;
          const elapsedSec = (clock.now() - sendAt) / 1000;
          const ov = scenario.onReply({
            selectedCurrent: current,
            sendCount: pageSendCount,
            elapsedSec,
            poll,
          });
          const count = ov.count ?? replies;
          replies = Math.max(replies, count);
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
            url: "https://m365.cloud.microsoft/home",
            conversation: "conv-m",
            banner: null,
            bannerText: "",
            error: null,
            errorText: "",
            users,
            generating: false,
            stopVisible: false,
            streamingVisible: false,
            ...ov,
          };
          return base as T;
        }
        throw new Error(`Unhandled call: ${fn.name}`);
      },
      async callObject() {
        return undefined;
      },
      async command<T = Record<string, unknown>>(method: string, params: Record<string, unknown> = {}): Promise<T> {
        if (method === "Page.navigate") {
          users = 0;
          replies = 0;
          pageSendCount = 0;
          editorText = "";
          return {} as T;
        }
        if (method === "Input.insertText") {
          editorText += typeof params.text === "string" ? params.text : "";
          return {} as T;
        }
        if (method === "Input.dispatchKeyEvent" && params.key === "Backspace") {
          editorText = "";
        }
        return {} as T;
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
      return makePage(target.id ?? "main-1");
    },
    async createTarget(_s, params) {
      const id = `w-${workerSeq++}`;
      targets = [
        ...targets,
        { id, type: "page", url: params.url, webSocketDebuggerUrl: `ws://127.0.0.1:9222/devtools/page/${id}` },
      ];
      return id;
    },
    async getWindowForTarget() {
      return 1;
    },
    async setWindowBounds() {},
    async closeTarget(_s, id) {
      targets = targets.filter((t) => t.id !== id);
      return true;
    },
  };

  const settings = settingsSchema.parse({ account: "owner@example.invalid" });
  const driver = createCopilotDriver({
    settings: () => settings,
    configDir: process.cwd() + "/config",
    transport,
    clock,
    selectors: { ...defaultSelectorsConfig(), minSendIntervalMs: 0 },
    modelsConfig: defaultModelsConfig(),
  });
  return { driver, get sendCount() { return sendCount; } };
}

function makeHooks() {
  const notes: NoteCode[] = [];
  const hooks: TurnHooks = {
    step() {},
    note: (c) => notes.push(c),
    snapshot() {},
    progress() {},
    sent() {},
    cancelled: () => false,
  };
  return { hooks, notes };
}

test("モデル切替成功（サブメニュー展開含む）と選択不可→auto フォールバック（MODEL_UNAVAILABLE）", async () => {
  const clock = new VirtualClock();
  const { driver } = createModelTestDriver(clock, {
    topMenu: [
      { label: "Auto", subText: "", testId: "", trigger: false, checked: true, disabled: false },
      { label: "GPT-5.2", subText: "", testId: "", trigger: false, checked: false, disabled: false },
      { label: "Claude", subText: "", testId: "claude", trigger: true, checked: false, disabled: false },
    ],
    submenus: {
      Claude: [
        { label: "Claude Opus 4.5", subText: "", testId: "", trigger: false, checked: false, disabled: false },
        { label: "Claude Sonnet 4.5", subText: "", testId: "", trigger: false, checked: false, disabled: true },
      ],
    },
    onReply: ({ selectedCurrent, sendCount }) => ({
      count: sendCount,
      copyReady: true,
      text: `by ${selectedCurrent}`,
      answerHtml: `<p>by ${selectedCurrent}</p>`,
    }),
  });

  // Opus 選択成功
  const w1 = await driver.open("worker", 0, 2);
  const h1 = makeHooks();
  const r1 = await w1.turn(
    { prompt: "opus test", model: "opus", attachments: [], expectedTurnIndex: 1 },
    h1.hooks,
  );
  assert.equal(r1.modelUsed, "opus");
  assert.equal(r1.html, "<p>by Claude Opus 4.5</p>");
  assert.equal(h1.notes.length, 0);
  await w1.close();

  // Sonnet は disabled のため auto へフォールバック（MODEL_UNAVAILABLE）
  const w2 = await driver.open("worker", 1, 2);
  const h2 = makeHooks();
  const r2 = await w2.turn(
    { prompt: "sonnet test", model: "sonnet", attachments: [], expectedTurnIndex: 1 },
    h2.hooks,
  );
  assert.equal(r2.modelUsed, "auto");
  assert.equal(r2.html, "<p>by Auto</p>");
  assert.deepEqual(h2.notes, ["MODEL_UNAVAILABLE"]);
  await w2.close();
});

test("上限バナー→auto 再送 1 回（MODEL_FALLBACK）＆ exhausted() 共有で後続ワーカーが先回り auto", async () => {
  const clock = new VirtualClock();
  const { driver, sendCount } = createModelTestDriver(clock, {
    topMenu: [
      { label: "Auto", subText: "", testId: "", trigger: false, checked: true, disabled: false },
      { label: "Claude Opus 4.5", subText: "", testId: "", trigger: false, checked: false, disabled: false },
    ],
    onReply: ({ selectedCurrent, sendCount: sc }) => {
      if (selectedCurrent === "Claude Opus 4.5") {
        return {
          count: 0,
          generating: false,
          banner: "今週の Claude Opus 4.5 アクセスを使用しました",
          bannerText:
            "今週の Claude Opus 4.5 アクセスを使用しました。現在、Auto を使用しています。",
        };
      }
      // Auto へ切替後も旧バナーが残っていても無視して正常完了する
      return {
        count: sc,
        generating: false,
        copyReady: true,
        banner: "現在、Auto を使用しています",
        bannerText:
          "今週の Claude Opus 4.5 アクセスを使用しました。現在、Auto を使用しています。",
        text: "Autoで回答",
        answerHtml: "<p>Autoで回答</p>",
      };
    },
  });

  const w1 = await driver.open("worker", 0, 2);
  const h1 = makeHooks();
  const r1 = await w1.turn(
    { prompt: "first", model: "opus", attachments: [], expectedTurnIndex: 1 },
    h1.hooks,
  );
  assert.equal(r1.modelUsed, "auto");
  assert.equal(r1.html, "<p>Autoで回答</p>");
  assert.deepEqual(h1.notes, ["MODEL_FALLBACK"]);
  assert.deepEqual(driver.exhausted(), ["opus"]);
  await w1.close();

  // 後続ワーカーは exhausted() 共有により最初から auto へ切替（opus で無駄送信しない）
  const w2 = await driver.open("worker", 1, 2);
  const h2 = makeHooks();
  const r2 = await w2.turn(
    { prompt: "second", model: "opus", attachments: [], expectedTurnIndex: 1 },
    h2.hooks,
  );
  assert.equal(r2.modelUsed, "auto");
  assert.deepEqual(h2.notes, ["MODEL_FALLBACK"]);
  await w2.close();
  void sendCount;
});

test("auto でも上限なら再送せず Fault('COPILOT_LIMIT_AUTO')", async () => {
  const clock = new VirtualClock();
  const env = createModelTestDriver(clock, {
    topMenu: [
      { label: "Auto", subText: "", testId: "", trigger: false, checked: true, disabled: false },
    ],
    onReply: () => ({
      count: 0,
      generating: false,
      limit: "利用の上限",
      limitIn: "page",
    }),
  });

  const s = await env.driver.open("orchestrator", 0, 1);
  const h = makeHooks();
  await assert.rejects(
    s.turn({ prompt: "auto limit", model: "auto", attachments: [], expectedTurnIndex: 1 }, h.hooks),
    { code: "COPILOT_LIMIT_AUTO" },
  );
  assert.equal(env.sendCount, 1, "auto 上限時は再送しない");
  assert.equal(h.notes.length, 0);
  await s.close();
});

test("別モデル名の上限バナーは無視して選択モデルで完了する", async () => {
  const clock = new VirtualClock();
  const env = createModelTestDriver(clock, {
    topMenu: [
      { label: "Auto", subText: "", testId: "", trigger: false, checked: true, disabled: false },
      { label: "Claude Opus 4.5", subText: "", testId: "", trigger: false, checked: false, disabled: false },
    ],
    onReply: ({ sendCount, elapsedSec }) => {
      if (elapsedSec < 12) {
        return {
          count: 0,
          generating: false,
          banner: "今週の GPT-5.2 アクセスを使用しました",
          bannerText: "今週の GPT-5.2 アクセスを使用しました。現在、Auto を使用しています。",
        };
      }
      return {
        count: sendCount,
        generating: false,
        copyReady: true,
        text: "Opus完了",
        answerHtml: "<p>Opus完了</p>",
      };
    },
  });

  const s = await env.driver.open("worker", 0, 1);
  const h = makeHooks();
  const res = await s.turn(
    { prompt: "other banner", model: "opus", attachments: [], expectedTurnIndex: 1 },
    h.hooks,
  );
  assert.equal(res.modelUsed, "opus");
  assert.equal(res.html, "<p>Opus完了</p>");
  assert.equal(h.notes.length, 0);
  assert.deepEqual(env.driver.exhausted(), []);
  await s.close();
});
