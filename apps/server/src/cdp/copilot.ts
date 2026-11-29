import type { Settings } from "@hub/contracts";
import { Fault } from "../db/store";
import { CDP } from "./client";
import { setTimeout as delay } from "node:timers/promises";
export type Selectors = Record<string, string[]>;
interface View {
  error?: string;
  pending?: string;
  banner?: string;
  user?: string;
  userMatches?: boolean;
  answerText?: string;
  answer?: string;
  conversation?: string;
  input?: string;
  stop?: boolean;
  ready?: boolean;
  copyReady?: boolean;
  count?: number;
}
export function inspectCopilot(
  selectors: Selectors,
  targetUrl: string,
  account: string,
  action: string,
  prompt: string,
): View {
  const target = new URL(targetUrl);
  const path = target.pathname.replace(/\/$/, "");
  if (location.origin !== target.origin ||
      !(location.pathname === path || location.pathname.startsWith(path + "/")))
    return { error: "TARGET_MISMATCH" };
  function nodes(key: string) {
    for (const sel of selectors[key] ?? []) {
      const matches = Array.from(
        document.querySelectorAll<HTMLElement>(sel),
      ).filter((e) => e.getClientRects().length);
      if (matches.length) return matches;
    }
    return [];
  }
  function one(key: string) {
    const els = nodes(key);
    if (els.length > 1) throw Error("AMBIGUOUS_SELECTOR");
    return els[0];
  }
  const loading = action === "loading";
  if (loading) {
    if (document.readyState === "loading" || !nodes("input").length)
      return { ready: false, pending: "COPILOT_NOT_READY" };
    if (["input", "account", "mode", "newChat"].some(key => nodes(key).length > 1))
      return { ready: false, pending: "AMBIGUOUS_SELECTOR" };
  }
  const identity = one("account");
  const emails =
    (
      identity?.getAttribute("data-account-email") ??
      identity?.getAttribute("title")?.match(/\S+@\S+/)?.[0] ??
      identity?.getAttribute("aria-label") ??
      identity?.innerText ??
      ""
    ).match(/[^\s<>()「」、,;:]+@[^\s<>()「」、,;:]+/g) ?? [];
  if (loading && !emails.length) return { ready: false, pending: "ACCOUNT_MISMATCH" };
  if (emails.length !== 1 || emails[0].toLowerCase() !== account.toLowerCase())
    return { error: "ACCOUNT_MISMATCH" };
  const messageSelector = [...(selectors.answer ?? []), ...(selectors.user ?? [])].join(",");
  const outsideMessage = (el: HTMLElement) =>
    !messageSelector || (!el.closest(messageSelector) && !el.querySelector(messageSelector));
  const alerts = Array.from(document.querySelectorAll<HTMLElement>('[role="alert"]'))
    .filter((el) => el.getClientRects().length && outsideMessage(el)).map((el) => el.innerText).join(" ");
  const banner = nodes("throttled").some(outsideMessage) || /利用制限|使用上限|rate limit|usage limit/i.test(alerts)
    ? "COPILOT_LIMIT"
    : nodes("errorBanner").some(outsideMessage) || /問題が発生|something went wrong/i.test(alerts)
      ? "COPILOT_UNAVAILABLE" : undefined;
  if (banner && action !== "response" && action !== "stop") return { error: banner };
  if (!one("mode")) return loading ? { ready: false, pending: "WORK_MODE_REQUIRED" } : { error: "WORK_MODE_REQUIRED" };
  const input = one("input"),
    value = input instanceof HTMLTextAreaElement ? input.value : input?.innerText,
    normalized = value?.replace(/[\u200B\uFEFF]/g, "").trim();
  if (loading) return { ready: !!input };
  if (action === "new") {
    const b = one("newChat");
    if (!b) return { error: "UNKNOWN_DOM" };
    b.click();
    return {};
  }
  if (action === "focus") {
    if (!input || normalized) return { error: "INPUT_NOT_EMPTY" };
    input.focus();
  }
  const send = one("send"),
    stop = one("stop"),
    ready = !!send && !send.matches(':disabled,[aria-disabled="true"]');
  function matchesPrompt(text = "") {
    const clean = (v: string) => v.replace(/\s+/g, " ").trim();
    const a = clean(text),
      b = clean(prompt);
    return a === b;
  }
  if (action === "send") {
    if (nodes("user").length || nodes("answer").length)
      return { error: "NEW_CHAT_UNCONFIRMED" };
    if (
      !ready ||
      !prompt ||
      !matchesPrompt(value) ||
      document.activeElement !== input
    )
      return { error: "INPUT_MISMATCH" };
    send.click();
    return {};
  }
  if (action === "stop") {
    if (!stop) return { error: "STOP_UNCONFIRMED" };
    stop.click();
  }
  const users = nodes("user"),
    user = users.at(-1),
    answer = nodes("answer").at(-1);
  return {
    input: normalized,
    banner,
    conversation:
      one("conversation")?.getAttribute("data-conversation-id") ??
      new URL(location.href).searchParams.get("conversationId") ??
      new URL(location.href).searchParams.get("threadId") ??
      location.pathname.match(/\/chat\/(?:conversation\/)?([0-9a-f-]{16,})(?:\/|$)/i)?.[1] ??
      "",
    user: user?.innerText,
    userMatches: matchesPrompt(user?.innerText),
    answerText: answer?.innerText,
    copyReady: !!answer && nodes("copy").some((button) =>
      answer.contains(button) || (!!answer.parentElement && answer.parentElement.contains(button))),
    count: users.length,
    answer:
      user &&
      answer &&
      user.compareDocumentPosition(answer) & Node.DOCUMENT_POSITION_FOLLOWING
        ? answer.innerHTML
        : undefined,
    stop: !!stop,
    ready,
  };
}
let lastSend = 0;
export async function chat(
  s: Settings,
  selectors: Selectors,
  minInterval: number,
  prompt: string,
  hooks: {
    connected: () => void;
    cancel: () => boolean;
    sent: () => void;
    snapshot: (html: string) => void;
  },
) {
  const tab = await CDP.connect(s, s.copilotUrl);
  try {
    hooks.connected();
    const view = async (action = "read") => {
      const v = await tab.call<View>(
        inspectCopilot,
        selectors,
        s.copilotUrl,
        s.account,
        action,
        prompt,
      );
      if (v.error) throw new Fault(v.error);
      return v;
    };
    if (hooks.cancel()) throw new Fault("CANCELLED");
    for (let attempt = 0; ; attempt++) {
      const state = await view("loading");
      if (state.ready) break;
      if (hooks.cancel()) throw new Fault("CANCELLED");
      if (attempt >= 19) throw new Fault(state.pending ?? "COPILOT_NOT_READY");
      await delay(500);
    }
    await view("new");
    let fresh = false;
    for (let i = 0; i < 25; i++) {
      await delay(200);
      const v = await view();
      if (v.count === 0 && !v.input && v.input !== undefined) {
        fresh = true;
        break;
      }
    }
    if (!fresh) throw new Fault("NEW_CHAT_UNCONFIRMED");
    await delay(Math.max(0, lastSend + minInterval - Date.now()));
    if (hooks.cancel()) throw new Fault("CANCELLED");
    await view("focus");
    await tab.command("Input.insertText", { text: prompt });
    if (hooks.cancel()) throw new Fault("CANCELLED");
    hooks.sent();
    await view("send");
    lastSend = Date.now();
    let conversation = "",
      previous = "",
      previousText = "",
      sawStop = false,
      stable = 0;
    let banner: string | undefined;
    for (let i = 0; i < 900; i++) {
      await delay(400);
      const v = await view("response");
      if (v.banner) banner = v.banner;
      if (hooks.cancel()) {
        await view("stop");
        for (let i = 0; i < 10; i++) {
          await delay(300);
          if (!(await view("response")).stop) throw new Fault("CANCELLED");
        }
        throw new Fault("STOP_UNCONFIRMED");
      }
      if (v.stop) sawStop = true;
      if (!v.user || !v.answerText || v.stop) stable = 0;
      if (!v.user) continue;
      if (
        v.count !== 1 ||
        !v.userMatches ||
        (conversation && v.conversation && conversation !== v.conversation)
      )
        throw new Fault("CONVERSATION_MISMATCH");
      if (v.conversation) conversation = v.conversation;
      if (!v.answer) continue;
      if (previous !== v.answer) {
        previous = v.answer;
        hooks.snapshot(previous);
      }
      stable =
        (sawStop || v.copyReady) &&
        !v.stop &&
        v.answerText?.trim() &&
        v.answerText === previousText
          ? stable + 1
          : 0;
      previousText = v.answerText ?? "";
      if (stable >= (sawStop ? 3 : 8)) return { html: previous, conversation };
    }
    throw new Fault(banner ?? "RESPONSE_TIMEOUT");
  } finally {
    tab.close();
  }
}
