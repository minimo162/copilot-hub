import type { Settings } from "@hub/contracts";
import { Fault } from "../db/store";
import { CDP } from "./client";
import { setTimeout as delay } from "node:timers/promises";
export type Selectors = Record<string, string[]>;
interface View {
  error?: string;
  user?: string;
  userMatches?: boolean;
  answerText?: string;
  answer?: string;
  conversation?: string;
  input?: string;
  stop?: boolean;
  ready?: boolean;
  count?: number;
}
function inspect(
  selectors: Selectors,
  origin: string,
  account: string,
  action: string,
  prompt: string,
): View {
  if (location.origin !== origin) return { error: "TARGET_MISMATCH" };
  function nodes(key: string) {
    for (const sel of selectors[key]) {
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
  const identity = one("account");
  const emails =
    (
      identity?.getAttribute("data-account-email") ??
      identity?.getAttribute("aria-label") ??
      identity?.innerText ??
      ""
    ).match(/[^\s<>()「」、,;:]+@[^\s<>()「」、,;:]+/g) ?? [];
  if (emails.length !== 1 || emails[0].toLowerCase() !== account.toLowerCase())
    return { error: "ACCOUNT_MISMATCH" };
  if (one("throttled") || one("errorBanner"))
    return { error: "COPILOT_UNAVAILABLE" };
  if (!one("mode")) return { error: "WORK_MODE_REQUIRED" };
  const input = one("input"),
    value =
      input instanceof HTMLTextAreaElement ? input.value : input?.innerText;
  if (action === "new") {
    const b = one("newChat");
    if (!b) return { error: "UNKNOWN_DOM" };
    b.click();
    return {};
  }
  if (action === "focus") {
    if (!input || value) return { error: "INPUT_NOT_EMPTY" };
    input.focus();
  }
  const send = one("send"),
    stop = one("stop"),
    ready = !!send && !send.matches(':disabled,[aria-disabled="true"]');
  function matchesPrompt(text = "") {
    const clean = (v: string) => v.replace(/\s+/g, " ").trim();
    const a = clean(text),
      b = clean(prompt);
    return (
      a.length === b.length &&
      a.slice(0, 80) === b.slice(0, 80) &&
      a.slice(-80) === b.slice(-80)
    );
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
    input: value,
    conversation:
      one("conversation")?.getAttribute("data-conversation-id") ??
      new URL(location.href).searchParams.get("conversationId") ??
      location.pathname.match(/\/chat\/([a-zA-Z0-9_-]{8,})(?:\/|$)/)?.[1] ??
      "",
    user: user?.innerText,
    userMatches: matchesPrompt(user?.innerText),
    answerText: answer?.innerText,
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
        inspect,
        selectors,
        new URL(s.copilotUrl).origin,
        s.account,
        action,
        prompt,
      );
      if (v.error) throw new Fault(v.error);
      return v;
    };
    if (hooks.cancel()) throw new Fault("CANCELLED");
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
    for (let i = 0; i < 900; i++) {
      await delay(400);
      const v = await view();
      if (hooks.cancel()) {
        await view("stop");
        for (let i = 0; i < 10; i++) {
          await delay(300);
          if (!(await view()).stop) throw new Fault("CANCELLED");
        }
        throw new Fault("STOP_UNCONFIRMED");
      }
      if (v.stop) sawStop = true;
      if (!v.user || !v.answerText || v.stop) stable = 0;
      if (!v.user) continue;
      if (
        v.count !== 1 ||
        !v.userMatches ||
        (conversation && conversation !== v.conversation)
      )
        throw new Fault("CONVERSATION_MISMATCH");
      conversation = v.conversation ?? "";
      if (!v.answer) continue;
      if (previous !== v.answer) {
        previous = v.answer;
        hooks.snapshot(previous);
      }
      stable =
        sawStop &&
        !v.stop &&
        v.answerText?.trim() &&
        v.answerText === previousText
          ? stable + 1
          : 0;
      previousText = v.answerText ?? "";
      if (conversation && stable >= 3) return { html: previous, conversation };
    }
    throw new Fault("RESPONSE_TIMEOUT");
  } finally {
    tab.close();
  }
}
