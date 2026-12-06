import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { runInNewContext } from "node:vm";
import { parseHTML } from "linkedom";
import { loadSelectorsConfig } from "../apps/server/src/cdp/config";
import {
  domClickAttachButton,
  domClickNewChat,
  domClickSend,
  domClickTempChatOff,
  domClickUploadMenu,
  domModelMenuStep,
  domReadAttachOverflowCount,
  domReadAttachmentSnapshot,
  domReadFreshProbe,
  domReadReplyInfo,
  domReadScreenState,
  domTagUploadInput,
  type ClickSendResult,
  type FreshProbeResult,
  type ModelMenuState,
  type NewChatClickResult,
  type ReplyInfoResult,
  type ScreenStateResult,
  type TagUploadInputResult,
} from "../apps/server/src/cdp/dom";

const selectors = loadSelectorsConfig(join(process.cwd(), "config"));

interface DomEnv {
  window: Window;
  document: Document;
  run<T>(fn: (...args: never[]) => T, ...args: unknown[]): T;
  cleanup(): void;
}

function loadFixture(name: string, urlStr: string): DomEnv {
  const html = readFileSync(join(process.cwd(), "tests", "fixtures", name), "utf8");
  const parsed = parseHTML(html);
  const { window, document, HTMLElement, Node } = parsed;
  const url = new URL(urlStr);

  // linkedom の要素サイズ・computedStyle を可視状態に揃える
  const origRectDesc = Object.getOwnPropertyDescriptor(
    HTMLElement.prototype,
    "getBoundingClientRect",
  );
  const origStyleDesc = Object.getOwnPropertyDescriptor(window, "getComputedStyle");
  Object.defineProperty(HTMLElement.prototype, "getBoundingClientRect", {
    configurable: true,
    value(this: HTMLElement) {
      if (this.getAttribute("data-hidden") === "1") {
        return { x: 0, y: 0, width: 0, height: 0, top: 0, left: 0, right: 0, bottom: 0, toJSON: () => ({}) };
      }
      return { x: 10, y: 10, width: 120, height: 32, top: 10, left: 10, right: 130, bottom: 42, toJSON: () => ({}) };
    },
  });
  Object.defineProperty(window, "getComputedStyle", {
    configurable: true,
    value(el: Element) {
      const hidden = el.getAttribute("data-hidden") === "1";
      const opacity = el.getAttribute("data-opacity") ?? "1";
      return {
        display: hidden ? "none" : "block",
        visibility: hidden ? "hidden" : "visible",
        opacity,
        pointerEvents: "auto",
        cursor: "pointer",
      };
    },
  });

  return {
    window,
    document,
    run<T>(fn: (...args: never[]) => T, ...args: unknown[]): T {
      return runInNewContext(`(${fn.toString()})(...args)`, {
        args,
        window,
        document,
        location: url,
        URL,
        Node,
        HTMLElement,
        performance: { now: () => 1000, getEntriesByType: () => [] },
        screen: { availLeft: 0, availTop: 0, availWidth: 1920, availHeight: 1040 },
        __name: (v: unknown) => v,
      }) as T;
    },
    cleanup() {
      if (origRectDesc) {
        Object.defineProperty(HTMLElement.prototype, "getBoundingClientRect", origRectDesc);
      } else {
        Reflect.deleteProperty(HTMLElement.prototype, "getBoundingClientRect");
      }
      if (origStyleDesc) {
        Object.defineProperty(window, "getComputedStyle", origStyleDesc);
      } else {
        Reflect.deleteProperty(window, "getComputedStyle");
      }
    },
  };
}

test("/home 画面ゲート許可と ?auth=2 でのサインイン誤判定防止、アカウント・職場モード照合", () => {
  const env = loadFixture("home-composer.html", "https://m365.cloud.microsoft/home?auth=2");
  try {
    const state = env.run<ScreenStateResult>(domReadScreenState, {
      inputSelectors: selectors.input,
      fileSelectors: [...selectors.fileInput, ...selectors.fileInputFallback],
      modeSelectors: selectors.mode,
      accountSelectors: selectors.account,
      copilotUrl: "https://m365.cloud.microsoft/chat",
      homePathRegex: selectors.newChatPathRegex,
      account: "owner@example.invalid",
    });
    assert.equal(state.ready, true);
    assert.equal(state.homeComposer, true);
    assert.equal(state.signinRequired, false);
    assert.equal(state.accountStatus, "ok");
    assert.equal(state.workModeOk, true);

    // アカウント不一致を検知
    const mismatch = env.run<ScreenStateResult>(domReadScreenState, {
      inputSelectors: selectors.input,
      fileSelectors: [...selectors.fileInput, ...selectors.fileInputFallback],
      modeSelectors: selectors.mode,
      accountSelectors: selectors.account,
      copilotUrl: "https://m365.cloud.microsoft/chat",
      homePathRegex: selectors.newChatPathRegex,
      account: "other@example.invalid",
    });
    assert.equal(mismatch.accountStatus, "mismatch");

    // 職場モード未選択を検知
    const workTab = env.document.querySelector('[aria-label="職場"]')!;
    workTab.setAttribute("aria-selected", "false");
    const noWork = env.run<ScreenStateResult>(domReadScreenState, {
      inputSelectors: selectors.input,
      fileSelectors: [...selectors.fileInput, ...selectors.fileInputFallback],
      modeSelectors: selectors.mode,
      accountSelectors: selectors.account,
      copilotUrl: "https://m365.cloud.microsoft/chat",
      homePathRegex: selectors.newChatPathRegex,
      account: "owner@example.invalid",
    });
    assert.equal(noWork.workModeOk, false);
  } finally {
    env.cleanup();
  }
});

test("一時的なチャット検知とトグル解除、新規ボタン探索で一時的なチャット・履歴を誤クリックしない", () => {
  const env = loadFixture("home-composer.html", "https://m365.cloud.microsoft/home");
  try {
    const toggle = env.document.querySelector("#temp-chat-toggle")!;
    let tempClicked = 0;
    toggle.addEventListener("click", () => {
      tempClicked++;
      toggle.setAttribute("aria-pressed", "false");
    });

    const newBtn = env.document.querySelector("#new-chat-btn")!;
    let newClicked = 0;
    newBtn.addEventListener("click", () => {
      newClicked++;
    });

    const historyLink = env.document.querySelector("nav a")!;
    let historyClicked = 0;
    historyLink.addEventListener("click", () => {
      historyClicked++;
    });

    // 一時的なチャット OFF の空 /home
    const probeOff = env.run<FreshProbeResult>(domReadFreshProbe, {
      inputSelectors: selectors.input,
      itemSelectors: selectors.attachmentItem,
      userSelector: selectors.user.join(","),
      copilotUrl: "https://m365.cloud.microsoft/chat",
      homePathRegex: selectors.newChatPathRegex,
    });
    assert.equal(probeOff.home, true);
    assert.equal(probeOff.tempChat, false);
    assert.equal(probeOff.editorLen, 0);

    // 一時的なチャット ON を検知し、domClickTempChatOff でトグルだけ切る
    toggle.setAttribute("aria-pressed", "true");
    const probeOn = env.run<FreshProbeResult>(domReadFreshProbe, {
      inputSelectors: selectors.input,
      itemSelectors: selectors.attachmentItem,
      userSelector: selectors.user.join(","),
      copilotUrl: "https://m365.cloud.microsoft/chat",
      homePathRegex: selectors.newChatPathRegex,
    });
    assert.equal(probeOn.tempChat, true);

    const offRes = env.run<{ clicked: boolean; label: string }>(domClickTempChatOff);
    assert.equal(offRes.clicked, true);
    assert.equal(tempClicked, 1);

    // 新規チャットボタン探索は「新規」を押し、一時的なチャットや履歴リンクは除外する
    const clickRes = env.run<NewChatClickResult>(domClickNewChat);
    assert.equal(clickRes.clicked, true);
    assert.equal(clickRes.label, "新規");
    assert.equal(newClicked, 1);
    assert.equal(historyClicked, 0);
    assert.equal(tempClicked, 1);

    // 「新規」ボタンが無い場合でも履歴リンクや一時的なチャットは押さない
    newBtn.remove();
    const clickNone = env.run<NewChatClickResult>(domClickNewChat);
    assert.equal(clickNone.clicked, false);
    assert.equal(historyClicked, 0);
    assert.ok(clickNone.rejected.some((r) => r.why === "history"));
  } finally {
    env.cleanup();
  }
});

test("フィードバックを送信ボタンを送信ボタンと誤認しない", () => {
  const env = loadFixture("home-composer.html", "https://m365.cloud.microsoft/home");
  try {
    const sendBtn = env.document.querySelector("#send-btn") as HTMLButtonElement;
    const fbBtn = env.document.querySelector('[aria-label="フィードバックを送信"]')!;
    let sendClicks = 0;
    let fbClicks = 0;
    sendBtn.addEventListener("click", () => {
      sendClicks++;
    });
    fbBtn.addEventListener("click", () => {
      fbClicks++;
    });

    // 本物の送信ボタンが無効なとき、フィードバックボタンを絶対に押さない
    sendBtn.disabled = true;
    const disabledRes = env.run<ClickSendResult>(
      domClickSend,
      "https://m365.cloud.microsoft/chat",
    );
    assert.equal(disabledRes.clicked, false);
    assert.equal(fbClicks, 0);
    assert.equal(sendClicks, 0);
    assert.ok(
      disabledRes.candidates.some(
        (c) =>
          c.label.includes("フィードバック") &&
          c.reasons.includes("non-send-control"),
      ),
    );

    // 本物の送信ボタンが有効ならそちらを押す
    sendBtn.disabled = false;
    const okRes = env.run<ClickSendResult>(
      domClickSend,
      "https://m365.cloud.microsoft/chat",
    );
    assert.equal(okRes.clicked, true);
    assert.equal(okRes.label, "送信");
    assert.equal(sendClicks, 1);
    assert.equal(fbClicks, 0);
  } finally {
    env.cleanup();
  }
});

test("添付 DOM：input タグ付け・チップ名境界照合・オーバーフロー数・クラウドメニュー除外", () => {
  const env = loadFixture("attach-chips.html", "https://m365.cloud.microsoft/home");
  try {
    // 無関係な画像入力や disabled 入力ではなく、composer 内の #upload-file-button を採用
    const tagRes = env.run<TagUploadInputResult>(domTagUploadInput, selectors.input);
    assert.ok(tagRes.picked >= 0);
    const tagged = env.document.querySelector('input[data-allin-upload="1"]');
    assert.equal(tagged?.id, "upload-file-button");

    // チップ照合：装飾付き aria-label から境界一致で抽出
    const snap = env.run(domReadAttachmentSnapshot, {
      itemSelectors: selectors.attachmentItem,
      nameSelectors: selectors.attachmentName,
      listSelectors: selectors.attachmentList,
      expectedNames: ["doc_01.txt", "doc_02.pdf", "part10of10.txt"],
    });
    assert.equal(snap.count, 3);
    const flatNames = snap.items.flatMap((i) => i.names);
    assert.ok(flatNames.includes("doc_01.txt"));
    assert.ok(flatNames.includes("doc_02.pdf"));
    assert.ok(flatNames.includes("part10of10.txt"));

    // part1of10.txt は part10of10.txt に誤一致しない（allinChipToken 境界照合）
    const boundarySnap = env.run(domReadAttachmentSnapshot, {
      itemSelectors: selectors.attachmentItem,
      nameSelectors: selectors.attachmentName,
      listSelectors: selectors.attachmentList,
      expectedNames: ["part1of10.txt"],
    });
    assert.equal(boundarySnap.items.flatMap((i) => i.names).includes("part1of10.txt"), false);

    // +2 オーバーフロー検出
    const ov = env.run(domReadAttachOverflowCount, {
      inputSelectors: selectors.input,
      listSelectors: selectors.attachmentList,
    });
    assert.equal(ov.found, true);
    assert.equal(ov.n, 2);

    // ＋ボタンクリックとメニュー選択（OneDrive/SharePoint を除外し「このデバイスからアップロード」のみ押す）
    let localClicked = 0;
    let cloudClicked = 0;
    env.document.querySelector("#menu-local")!.addEventListener("click", () => {
      localClicked++;
    });
    env.document.querySelector("#menu-onedrive")!.addEventListener("click", () => {
      cloudClicked++;
    });
    env.document.querySelector("#menu-sharepoint")!.addEventListener("click", () => {
      cloudClicked++;
    });
    const plusRes = env.run(domClickAttachButton, selectors.input);
    assert.equal(plusRes.clicked, true);
    const menuRes = env.run(domClickUploadMenu);
    assert.equal(menuRes.clicked, true);
    assert.equal(menuRes.label, "このデバイスからアップロード");
    assert.equal(localClicked, 1);
    assert.equal(cloudClicked, 0);
  } finally {
    env.cleanup();
  }
});

test("応答進捗 DOM：cot-activity-panel・推論進捗・コピー完了・会話 ID を正しく抽出", () => {
  const env = loadFixture("reply-progress.html", "https://m365.cloud.microsoft/home");
  try {
    const info = env.run<ReplyInfoResult>(domReadReplyInfo, {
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
    assert.equal(info.users, 1);
    assert.equal(info.count, 1);
    assert.ok(info.panels >= 1);
    assert.ok(info.activityLen > 0);
    assert.ok(info.progressLabel.length > 0);
    assert.equal(info.copyReady, true);
    assert.equal(info.conversation, "conv-sample-0001");
    assert.match(info.text, /要点の整理が完了しました/);
    assert.equal(info.limit, null);
    assert.equal(info.busy, null);
  } finally {
    env.cleanup();
  }
});

test("モデルメニュー DOM：利用上限あり(benign)は有効扱い、上限到達/aria-disabled は disabled 扱い", () => {
  const env = loadFixture("model-menu.html", "https://m365.cloud.microsoft/home");
  try {
    const state = env.run<ModelMenuState>(domModelMenuStep, {
      op: "read",
      label: "",
      expires: Date.now() + 5000,
      origin: "https://m365.cloud.microsoft",
      sel: "#gptModeSwitcher",
    });
    assert.equal(state.present, true);
    assert.equal(state.open, true);
    assert.equal(state.current, "Auto");
    const gpt = state.items.find((x) => x.label === "GPT-5.2");
    const gptPro = state.items.find((x) => x.label === "GPT-5.2 Pro");
    const claudeTrig = state.items.find((x) => x.label === "Claude");
    assert.equal(gpt?.disabled, false);
    assert.equal(gptPro?.disabled, true);
    assert.equal(claudeTrig?.trigger, true);
  } finally {
    env.cleanup();
  }
});
