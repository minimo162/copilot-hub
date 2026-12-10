import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { runInNewContext } from "node:vm";
import { parseHTML } from "linkedom";
import { COPILOT_SURFACE_HOSTS } from "@hub/contracts";
import { loadModelsConfig, loadSelectorsConfig } from "../apps/server/src/cdp/config";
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
  domVerifyOrigin,
  type ClickSendResult,
  type FreshProbeResult,
  type ModelMenuState,
  type NewChatClickResult,
  type ReplyInfoResult,
  type ScreenStateResult,
  type TagUploadInputResult,
} from "../apps/server/src/cdp/dom";

const selectors = loadSelectorsConfig(join(process.cwd(), "config"));
const modelsCfg = loadModelsConfig(join(process.cwd(), "config"));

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

test("現行 /home（Work IQ スイッチ・画面にメール無し）：職場モードと UPN でアカウントを照合する", () => {
  const env = loadFixture("home-workiq.html", "https://copilot.cloud.microsoft/home");
  const read = (account: string) =>
    env.run<ScreenStateResult>(domReadScreenState, {
      inputSelectors: selectors.input,
      fileSelectors: [...selectors.fileInput, ...selectors.fileInputFallback],
      modeSelectors: selectors.mode,
      accountSelectors: selectors.account,
      accountKind: "work",
      copilotUrl: "https://m365.cloud.microsoft/chat",
      surfaceHosts: [...COPILOT_SURFACE_HOSTS],
      homePathRegex: selectors.newChatPathRegex,
      account,
    });
  try {
    // UPN がまだページに無い間は照合を保留（不一致にしない）
    const pending = read("owner@example.invalid");
    assert.equal(pending.ready, true);
    assert.equal(pending.workModeOk, true);
    assert.equal(pending.accountStatus, "pending");

    (env.window as unknown as Record<string, unknown>).nestedAppAuthService = {
      identity: { userPrincipalName: "Owner@Example.invalid", loginHint: "owner@example.invalid" },
      user: { profile: { upn: "owner@example.invalid" } },
    };
    assert.equal(read("owner@example.invalid").accountStatus, "ok");
    assert.equal(read("other@example.invalid").accountStatus, "mismatch");

    // Work IQ を OFF（Web のみ）にすると職場モード未選択
    env.document.querySelector('[aria-label="Work IQ"]')!.setAttribute("aria-checked", "false");
    assert.equal(read("owner@example.invalid").workModeOk, false);
  } finally {
    Reflect.deleteProperty(env.window, "nestedAppAuthService");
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

test("personal Copilot DOM：m365→copilot.cloud 転送・アカウント/モード判定・新セレクタ・URL 会話 ID・モデルメニュー読取", () => {
  const convUrl =
    "https://copilot.cloud.microsoft/chat/conversation/4c510778-c225-48e6-8acd-4c76412b6ca9?es=SSR&redirfrom=mcmToCcm";
  const env = loadFixture("personal-copilot.html", convUrl);
  try {
    // 1) personal + account 空 + copilotUrl=m365.cloud.microsoft → 同一面で ready & skip & workModeOk
    const sEmpty = env.run<ScreenStateResult>(domReadScreenState, {
      inputSelectors: selectors.input,
      fileSelectors: [...selectors.fileInput, ...selectors.fileInputFallback],
      modeSelectors: selectors.mode,
      accountSelectors: selectors.account,
      accountPersonalSelectors: selectors.accountPersonal,
      accountKind: "personal",
      modelSwitcherSelectors: selectors.modelSwitcher,
      surfaceHosts: [...COPILOT_SURFACE_HOSTS],
      copilotUrl: "https://m365.cloud.microsoft/chat",
      homePathRegex: selectors.newChatPathRegex,
      account: "",
    });
    assert.equal(sEmpty.originMatches, true);
    assert.equal(sEmpty.ready, true);
    assert.equal(sEmpty.workModeOk, true);
    assert.equal(sEmpty.workModeAmbiguous, false);
    assert.equal(sEmpty.accountStatus, "skip");
    assert.equal(sEmpty.modelSwitcherExists, true);

    // 2) personal + account 非空 + DOM にメールなし + 個人用アカウント表示あり → accountStatus="ok"
    const sPersonalOk = env.run<ScreenStateResult>(domReadScreenState, {
      inputSelectors: selectors.input,
      fileSelectors: [...selectors.fileInput, ...selectors.fileInputFallback],
      modeSelectors: selectors.mode,
      accountSelectors: selectors.account,
      accountPersonalSelectors: selectors.accountPersonal,
      accountKind: "personal",
      modelSwitcherSelectors: selectors.modelSwitcher,
      surfaceHosts: [...COPILOT_SURFACE_HOSTS],
      copilotUrl: "https://m365.cloud.microsoft/chat",
      homePathRegex: selectors.newChatPathRegex,
      account: "user@example.invalid",
    });
    assert.equal(sPersonalOk.accountStatus, "ok");

    // 3) personal + account 非空 + 個人用アカウント要素も消えた場合は pending（素通りの skip にしない）
    env.document.querySelector('[aria-label$="個人用アカウント"]')!.remove();
    const sPersonalNoBadge = env.run<ScreenStateResult>(domReadScreenState, {
      inputSelectors: selectors.input,
      fileSelectors: [...selectors.fileInput, ...selectors.fileInputFallback],
      modeSelectors: selectors.mode,
      accountSelectors: selectors.account,
      accountPersonalSelectors: selectors.accountPersonal,
      accountKind: "personal",
      modelSwitcherSelectors: selectors.modelSwitcher,
      surfaceHosts: [...COPILOT_SURFACE_HOSTS],
      copilotUrl: "https://m365.cloud.microsoft/chat",
      homePathRegex: selectors.newChatPathRegex,
      account: "user@example.invalid",
    });
    assert.equal(sPersonalNoBadge.accountStatus, "pending");

    // 3b) personal + account 非空 + DOM に別メールがあれば mismatch
    const wrongAcc = env.document.createElement("button");
    wrongAcc.setAttribute("aria-label", "other@example.invalid");
    env.document.querySelector("header")!.appendChild(wrongAcc);
    const sPersonalMismatch = env.run<ScreenStateResult>(domReadScreenState, {
      inputSelectors: selectors.input,
      fileSelectors: [...selectors.fileInput, ...selectors.fileInputFallback],
      modeSelectors: selectors.mode,
      accountSelectors: selectors.account,
      accountPersonalSelectors: selectors.accountPersonal,
      accountKind: "personal",
      modelSwitcherSelectors: selectors.modelSwitcher,
      surfaceHosts: [...COPILOT_SURFACE_HOSTS],
      copilotUrl: "https://m365.cloud.microsoft/chat",
      homePathRegex: selectors.newChatPathRegex,
      account: "user@example.invalid",
    });
    assert.equal(sPersonalMismatch.accountStatus, "mismatch");
    wrongAcc.remove();

    // 4) domVerifyOrigin と domClickSend が m365 ↔ copilot.cloud を許可し www.microsoft365.com は拒否
    assert.equal(
      env.run<{ ok: boolean }>(
        domVerifyOrigin,
        "https://m365.cloud.microsoft/chat",
        [...COPILOT_SURFACE_HOSTS],
      ).ok,
      true,
    );
    assert.equal(
      env.run<{ ok: boolean }>(
        domVerifyOrigin,
        "https://www.microsoft365.com/chat",
        [...COPILOT_SURFACE_HOSTS],
      ).ok,
      false,
    );
    const sendOk = env.run<ClickSendResult>(
      domClickSend,
      "https://m365.cloud.microsoft/chat",
      [...COPILOT_SURFACE_HOSTS],
    );
    assert.equal(sendOk.clicked, true);

    // 5) 新セレクタ：CopyButtonTestId・実 DOM 入れ子の user 件数（1ターン=1件 / 2ターン=2件）・URL 会話 ID・生成を停止する
    assert.equal(selectors.user.includes('[data-testid="chatQuestion"]'), false);
    const freshOne = env.run<FreshProbeResult>(domReadFreshProbe, {
      inputSelectors: selectors.input,
      itemSelectors: selectors.attachmentItem,
      userSelector: selectors.user.join(","),
      copilotUrl: "https://m365.cloud.microsoft/chat",
      homePathRegex: selectors.newChatPathRegex,
      surfaceHosts: [...COPILOT_SURFACE_HOSTS],
    });
    assert.equal(freshOne.users, 1);

    const infoDone = env.run<ReplyInfoResult>(domReadReplyInfo, {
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
    assert.equal(infoDone.users, 1);
    assert.equal(infoDone.count, 1);
    assert.equal(infoDone.copyReady, true);
    assert.equal(infoDone.stopVisible, false);
    assert.equal(infoDone.conversation, "4c510778-c225-48e6-8acd-4c76412b6ca9");

    // 2 ターン目を追加（実 DOM どおりの入れ子、2 ターン目回答には CopyButtonTestId がまだ無い状態）
    const listContainer = env.document.querySelector('[data-testid="MessageListContainer"]')!;
    const turn2User = env.document.createElement("div");
    turn2User.setAttribute("data-testid", "m365-chat-llm-web-ui-chat-message");
    turn2User.innerHTML = `
      <div>
        <div data-testid="chatQuestion">
          <div>
            <div class="fai-UserMessage fai-BebopUserMessage" role="article">
              <div class="fai-UserMessage__message fai-BebopUserMessage__message">
                <div data-testid="chatOutput">2 ターン目の質問文です</div>
              </div>
            </div>
          </div>
        </div>
      </div>`;
    const turn2Ai = env.document.createElement("div");
    turn2Ai.setAttribute("data-testid", "copilot-message-div");
    turn2Ai.innerHTML = `
      <div data-testid="copilot-message-reply-div">
        <div data-testid="chat-response-message">
          <div data-testid="lastChatMessage">
            <div><div><div>
              <div data-testid="markdown-reply"><div><p>2 ターン目の途中回答です。</p></div></div>
            </div></div></div>
          </div>
        </div>
      </div>`;
    listContainer.appendChild(turn2User);
    listContainer.appendChild(turn2Ai);

    const freshTwo = env.run<FreshProbeResult>(domReadFreshProbe, {
      inputSelectors: selectors.input,
      itemSelectors: selectors.attachmentItem,
      userSelector: selectors.user.join(","),
      copilotUrl: "https://m365.cloud.microsoft/chat",
      homePathRegex: selectors.newChatPathRegex,
      surfaceHosts: [...COPILOT_SURFACE_HOSTS],
    });
    assert.equal(freshTwo.users, 2);

    // 1 ターン目にコピーボタンが残っていても 2 ターン目に無ければ copyReady=false
    const infoTwoMid = env.run<ReplyInfoResult>(domReadReplyInfo, {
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
    assert.equal(infoTwoMid.users, 2);
    assert.equal(infoTwoMid.count, 2);
    assert.equal(infoTwoMid.copyReady, false);

    // 2 ターン目の copilot-message-div 内にコピーボタンが現れたら copyReady=true
    const turn2CopyBox = env.document.createElement("div");
    turn2CopyBox.setAttribute("data-testid", "CopyButtonContainerTestId");
    turn2CopyBox.innerHTML =
      '<button type="button" aria-label="応答のコピー" data-testid="CopyButtonTestId">コピー</button>';
    turn2Ai.appendChild(turn2CopyBox);
    const infoTwoDone = env.run<ReplyInfoResult>(domReadReplyInfo, {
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
    assert.equal(infoTwoDone.users, 2);
    assert.equal(infoTwoDone.count, 2);
    assert.equal(infoTwoDone.copyReady, true);

    // 生成を停止するボタンを表示すると generating=true
    const stopBtn = env.document.querySelector("#stop-btn")!;
    stopBtn.removeAttribute("data-hidden");
    const infoGen = env.run<ReplyInfoResult>(domReadReplyInfo, {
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
    assert.equal(infoGen.stopVisible, true);
    assert.equal(infoGen.generating, true);

    // 6) 一時的なチャットボタンを誤クリックせず「新しいチャット」だけ選ぶ
    let tempClicked = 0;
    env.document.querySelector("#temp-chat-toggle")!.addEventListener("click", () => {
      tempClicked++;
    });
    const newChat = env.run<NewChatClickResult>(domClickNewChat);
    assert.equal(newChat.clicked, true);
    assert.equal(newChat.label, "新しいチャット");
    assert.equal(tempClicked, 0);

    // 7) 個人面のモデル セレクター：PlusMenuPopover を混ぜずに Magic/Chat/Reasoning を読める・選べる
    const modelBtn = env.document.querySelector("#personal-model-btn")!;
    const modelMenu = env.document.querySelector("#personal-model-menu")!;
    let pickedTestId = "";
    modelBtn.addEventListener("click", () => {
      modelMenu.removeAttribute("data-hidden");
      modelBtn.setAttribute("aria-expanded", "true");
    });
    for (const item of Array.from(modelMenu.querySelectorAll('[role="menuitemradio"]'))) {
      item.addEventListener("click", () => {
        pickedTestId = item.getAttribute("data-testid") ?? "";
        for (const other of Array.from(modelMenu.querySelectorAll('[role="menuitemradio"]'))) {
          other.setAttribute("aria-checked", other === item ? "true" : "false");
        }
      });
    }
    const openRes = env.run<ModelMenuState>(domModelMenuStep, {
      op: "open",
      label: "",
      personal: true,
      expires: Date.now() + 5000,
      origin: "https://m365.cloud.microsoft",
      surfaceHosts: [...COPILOT_SURFACE_HOSTS],
      sel: modelsCfg.switcherSelectors[0],
      sels: modelsCfg.switcherSelectors,
      itemSelector: modelsCfg.personal.itemSelector,
    });
    assert.equal(openRes.present, true);

    // aria-haspopup が付いていても personal では trigger 扱いにせず在庫として読める
    const magicItem = modelMenu.querySelector('[data-testid="gptSubMenuModelTrigger-Magic"]')!;
    magicItem.setAttribute("aria-haspopup", "menu");
    const readRes = env.run<ModelMenuState>(domModelMenuStep, {
      op: "read",
      label: "",
      personal: true,
      expires: Date.now() + 5000,
      origin: "https://m365.cloud.microsoft",
      surfaceHosts: [...COPILOT_SURFACE_HOSTS],
      sel: modelsCfg.switcherSelectors[0],
      sels: modelsCfg.switcherSelectors,
      itemSelector: modelsCfg.personal.itemSelector,
    });
    assert.equal(readRes.open, true);
    assert.deepEqual(
      Array.from(readRes.items, (x) => x.testId),
      [
        "gptSubMenuModelTrigger-Magic",
        "gptSubMenuModelTrigger-Chat",
        "gptSubMenuModelTrigger-Reasoning",
      ],
    );
    assert.equal(readRes.items[0].trigger, false);

    env.run<ModelMenuState>(domModelMenuStep, {
      op: "pick",
      label: "",
      testId: "gptSubMenuModelTrigger-Reasoning",
      personal: true,
      expires: Date.now() + 5000,
      origin: "https://m365.cloud.microsoft",
      surfaceHosts: [...COPILOT_SURFACE_HOSTS],
      sel: modelsCfg.switcherSelectors[0],
      sels: modelsCfg.switcherSelectors,
      itemSelector: modelsCfg.personal.itemSelector,
    });
    assert.equal(pickedTestId, "gptSubMenuModelTrigger-Reasoning");

    // 8) document.readyState !== "complete" でも入力欄が見えていれば ready=true（遅延させない）
    Object.defineProperty(env.document, "readyState", {
      configurable: true,
      value: "loading",
    });
    const loadingState = env.run<ScreenStateResult>(domReadScreenState, {
      inputSelectors: selectors.input,
      fileSelectors: [...selectors.fileInput, ...selectors.fileInputFallback],
      modeSelectors: selectors.mode,
      accountSelectors: selectors.account,
      accountPersonalSelectors: selectors.accountPersonal,
      accountKind: "personal",
      modelSwitcherSelectors: selectors.modelSwitcher,
      surfaceHosts: [...COPILOT_SURFACE_HOSTS],
      copilotUrl: "https://m365.cloud.microsoft/chat",
      homePathRegex: selectors.newChatPathRegex,
      account: "",
    });
    assert.equal(loadingState.readyState, "loading");
    assert.equal(loadingState.ready, true);
    assert.equal(loadingState.signinRequired, false);
  } finally {
    env.cleanup();
  }
});

test("work モードのモデルメニュー：素の [role=menu]・data-testid 読み取り・testId pick は personal 限定", () => {
  const env = loadFixture("model-menu.html", "https://m365.cloud.microsoft/home");
  try {
    // work では data-testid を読まず data-test-id のみ読む／testId 一致での pick は行わない
    const gptEl = env.document.querySelector('[role="menuitem"]')!;
    gptEl.setAttribute("data-testid", "gptSubMenuModelTrigger-Fake");
    let clicked = 0;
    gptEl.addEventListener("click", () => {
      clicked++;
    });

    const workRead = env.run<ModelMenuState>(domModelMenuStep, {
      op: "read",
      label: "",
      expires: Date.now() + 5000,
      origin: "https://m365.cloud.microsoft",
      sel: "#gptModeSwitcher",
    });
    const first = workRead.items[0];
    assert.equal(first.testId, "");

    env.run<ModelMenuState>(domModelMenuStep, {
      op: "pick",
      label: "NON_EXISTENT_LABEL",
      testId: "gptSubMenuModelTrigger-Fake",
      expires: Date.now() + 5000,
      origin: "https://m365.cloud.microsoft",
      sel: "#gptModeSwitcher",
    });
    assert.equal(clicked, 0);

    // 素の [role="menu"]（.fui-MenuPopover / [data-portal-node] なし）は work では開いたメニューとみなさない
    for (const pop of Array.from(env.document.querySelectorAll(".fui-MenuPopover"))) {
      pop.classList.remove("fui-MenuPopover");
    }
    const workBareMenu = env.run<ModelMenuState>(domModelMenuStep, {
      op: "read",
      label: "",
      expires: Date.now() + 5000,
      origin: "https://m365.cloud.microsoft",
      sel: "#gptModeSwitcher",
    });
    assert.equal(workBareMenu.items.length, 0);

    const personalBareMenu = env.run<ModelMenuState>(domModelMenuStep, {
      op: "read",
      label: "",
      personal: true,
      expires: Date.now() + 5000,
      origin: "https://m365.cloud.microsoft",
      sel: "#gptModeSwitcher",
    });
    assert.ok(personalBareMenu.items.length > 0);
  } finally {
    env.cleanup();
  }
});

test("モデル項目ラベル取得セレクタ：work は .fui-MenuItemRadio__content 配下を使わず v1.0.0 と同じ取り方、personal は自動／クイック応答／Think Deeper を読める", () => {
  // 1) work モード：.fui-MenuItemRadio__content > div:first-child / span:first-child に
  //    主ラベル（primaryContentWrapper）と補足文（subText）が同居していても、
  //    外側 div/span に吸われず v1.0.0 と同じく主ラベルのみ取得する
  const workEnv = loadFixture("model-menu.html", "https://m365.cloud.microsoft/home");
  try {
    const popover = workEnv.document.querySelector(".fui-MenuPopover")!;
    const radioDiv = workEnv.document.createElement("div");
    radioDiv.setAttribute("role", "menuitemradio");
    radioDiv.setAttribute("aria-checked", "false");
    radioDiv.innerHTML =
      '<div class="fui-MenuItemRadio__content"><div><span class="fai-CapabilityPickerMenuItem__primaryContentWrapper">GPT-5.2 Thinking</span> <span class="fai-CapabilityPickerMenuItem__subText">複雑な推論向け</span></div></div>';
    popover.appendChild(radioDiv);

    const radioSpan = workEnv.document.createElement("div");
    radioSpan.setAttribute("role", "menuitemradio");
    radioSpan.setAttribute("aria-checked", "false");
    radioSpan.innerHTML =
      '<div class="fui-MenuItemRadio__content"><span><span class="fai-CapabilityPickerMenuItem__primaryContentWrapper">Claude Sonnet</span> <span class="fai-CapabilityPickerMenuItem__subText">補足説明</span></span></div>';
    popover.appendChild(radioSpan);

    const workRes = workEnv.run<ModelMenuState>(domModelMenuStep, {
      op: "read",
      label: "",
      expires: Date.now() + 5000,
      origin: "https://m365.cloud.microsoft",
      sel: "#gptModeSwitcher",
    });
    assert.deepEqual(
      Array.from(workRes.items, (x) => x.label),
      ["Auto", "GPT-5.2", "GPT-5.2 Pro", "Claude", "GPT-5.2 Thinking", "Claude Sonnet"],
    );
    assert.equal(workRes.items[4].subText, "複雑な推論向け");
    assert.equal(workRes.items[5].subText, "補足説明");
  } finally {
    workEnv.cleanup();
  }

  // 2) personal モード：.fui-MenuItemRadio__content 配下の先頭 div / span から自動・クイック応答・Think Deeper を取得できる
  const personalEnv = loadFixture(
    "personal-copilot.html",
    "https://copilot.cloud.microsoft/chat",
  );
  try {
    const btn = personalEnv.document.querySelector("#personal-model-btn")!;
    btn.setAttribute("aria-expanded", "true");
    const menu = personalEnv.document.querySelector("#personal-model-menu")!;
    menu.removeAttribute("data-hidden");
    const items = Array.from(menu.querySelectorAll('[role="menuitemradio"]'));
    items[0].innerHTML =
      '<div class="fui-MenuItemRadio__content"><div>自動</div><div>考える時間の長さを決定します</div></div>';
    items[1].innerHTML =
      '<div class="fui-MenuItemRadio__content"><span>クイック応答</span><span>すぐに回答します</span></div>';
    items[2].innerHTML =
      '<div class="fui-MenuItemRadio__content"><div>Think Deeper</div><div>より良い回答のために長く考えます</div></div>';

    const personalRes = personalEnv.run<ModelMenuState>(domModelMenuStep, {
      op: "read",
      label: "",
      personal: true,
      expires: Date.now() + 5000,
      origin: "https://m365.cloud.microsoft",
      surfaceHosts: [...COPILOT_SURFACE_HOSTS],
      sel: modelsCfg.switcherSelectors[0],
      sels: modelsCfg.switcherSelectors,
      itemSelector: modelsCfg.personal.itemSelector,
    });
    assert.deepEqual(
      Array.from(personalRes.items, (x) => x.label),
      ["自動", "クイック応答", "Think Deeper"],
    );
  } finally {
    personalEnv.cleanup();
  }
});

test("personal Copilot のコードブロック（.scriptor-component-code-block）：domReadReplyInfo が codes を抽出し、コード内の limit/busy 語を誤検知しない", () => {
  const env = loadFixture(
    "personal-copilot.html",
    "https://copilot.cloud.microsoft/chat/conversation/4c510778-c225-48e6-8acd-4c76412b6ca9",
  );
  try {
    const reply = env.document.querySelector('[data-testid="markdown-reply"]')!;
    const captured = readFileSync(
      join(process.cwd(), "tests", "fixtures", "personal-orchestrator-reply-1.html"),
      "utf8",
    );
    reply.innerHTML = captured;

    const info1 = env.run<ReplyInfoResult>(domReadReplyInfo, {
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
    assert.equal(info1.codes.length, 1);
    assert.equal(info1.codes[0].startsWith('{"hub":1,'), true);
    assert.equal(info1.limit, null);
    assert.equal(info1.busy, null);

    // 合成：コードブロック本文に limit / busy 語が入っていても lastText から除外され誤検知しない
    const lineDiv = reply.querySelector('[data-line-index="0"]')!;
    lineDiv.textContent = '{"note":"too many requests / 上限に達しました"}';
    const info2 = env.run<ReplyInfoResult>(domReadReplyInfo, {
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
    assert.equal(info2.limit, null);
    assert.equal(info2.busy, null);
    assert.deepEqual(Array.from(info2.codes), ['{"note":"too many requests / 上限に達しました"}']);
  } finally {
    env.cleanup();
  }
});
