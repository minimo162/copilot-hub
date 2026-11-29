import { test } from "node:test";
import assert from "node:assert/strict";
import { runInNewContext } from "node:vm";
import { settingsSchema } from "@hub/contracts";
import { CDP, ownsProfile } from "../apps/server/src/cdp/client";
import { readFileSync } from "node:fs";
import { parseHTML } from "linkedom";
import { chat, inspectCopilot } from "../apps/server/src/cdp/copilot";

test("tab selection ignores other paths and reports duplicate registered tabs", async (t) => {
  const s = settingsSchema.parse({ account: "owner" });
  const target = { url: s.copilotUrl, type: "page", webSocketDebuggerUrl: "" };
  const list = [
    target,
    { ...target, url: s.copilotUrl + "/conversation" },
    { ...target, url: s.copilotUrl + "other" },
  ];
  assert.equal(CDP.matches(list, s.copilotUrl).length, 2);
  assert.equal(CDP.matches(list, s.copilotUrl + "/").length, 2);
  assert.equal(CDP.matches(list, "https://example.invalid").length, 0);
  t.mock.method(CDP, "targets", async () => list);
  await assert.rejects(CDP.connect(s, s.copilotUrl), /DUPLICATE_TABS/);
});

test("normalized input and echoed text match; answer stabilizes after stop disappears with send disabled", async (t) => {
  const settings = settingsSchema.parse({ account: "owner@example.invalid" });
  const text = "a".repeat(90) + " middle\nline " + "b".repeat(90);
  let submitted = false,
    reads = 0,
    clicks = 0;
  class Element {
    innerText = "";
    innerHTML = "";
    value = "";
    disabled = false;
    getClientRects() {
      return [{}];
    }
    getAttribute(name: string) {
      return name === "data-account-email"
        ? settings.account
        : name === "data-conversation-id"
          ? "conversation"
          : null;
    }
    focus() {
      doc.activeElement = this;
    }
    matches() {
      return this.disabled;
    }
    click() {}
    compareDocumentPosition() {
      return 4;
    }
  }
  class Input extends Element {}
  const input = new Input(),
    send = new Element(),
    user = new Element(),
    answer = new Element(),
    button = new Element();
  const selectors = Object.fromEntries(
    [
      "input",
      "account",
      "mode",
      "throttled",
      "errorBanner",
      "newChat",
      "user",
      "answer",
      "send",
      "stop",
      "conversation",
    ].map((k) => [k, [k]]),
  );
  const doc = {
    activeElement: null as Element | null,
    querySelectorAll(key: string) {
      const nodes: Record<string, Element[]> = {
        account: [button],
        mode: [button],
        newChat: [button],
        conversation: [],
        input: [input],
        send: [send],
        user: submitted ? [user] : [],
        answer: submitted ? [answer] : [],
        stop: reads === 5 ? [button] : [],
      };
      return nodes[key] ?? [];
    },
  };
  send.click = () => {
    clicks++;
    submitted = true;
    send.disabled = true;
    user.innerText = input.value;
  };
  const fake = {
    call: async (fn: Function, ...args: unknown[]) => {
      if (submitted) {
        reads++;
        answer.innerText = reads > 6 ? "final" : "draft";
        answer.innerHTML =
          "<p data-tick='" + reads + "'>" + answer.innerText + "</p>";
      }
      assert.ok(
        reads < 15,
        "answer should finish with disabled send and changing HTML attributes",
      );
      return runInNewContext("(" + fn.toString() + ")(...args)", {
        args,
        document: doc,
        location: new URL(settings.copilotUrl),
        URL,
        HTMLTextAreaElement: Input,
        Node: { DOCUMENT_POSITION_FOLLOWING: 4 },
        __name: (v: unknown) => v,
      });
    },
    command: async () => {
      input.value = text.replace(/\s+/g, "  ");
    },
    close: () => {},
  };
  t.mock.method(CDP, "connect", async () => fake);
  const result = await chat(settings, selectors, 0, text, {
    connected() {},
    cancel: () => false,
    sent() {},
    snapshot() {},
  });
  assert.equal(result.conversation, "");
  assert.equal(clicks, 1);
  assert.match(result.html, /final/);
  assert.ok(reads >= 10);
});

test("a reused CDP port must belong to the dedicated loopback profile", () => {
  const flags = ["--user-data-dir=profile", "--remote-debugging-port=9222", "--remote-debugging-address=127.0.0.1"];
  assert.ok(ownsProfile(flags, "profile", 9222));
  assert.ok(!ownsProfile(flags, "personal", 9222));
  assert.ok(!ownsProfile(flags, "profile", 9223));
  assert.ok(!ownsProfile([...flags, "--user-data-dir=other"], "profile", 9222));
});

test("configured M365 editor and response selectors recognize a completed turn and rate limit", () => {
  const url = new URL("https://m365.cloud.microsoft/chat/?threadId=demo");
  const selectors = JSON.parse(readFileSync("config/selectors.ja.json", "utf8"));
  const { document, HTMLElement, HTMLTextAreaElement, Node } = parseHTML(
    '<html><body><button data-account-email="owner@example.invalid"></button>' +
    '<button role="tab" aria-label="Work" aria-selected="true"></button>' +
    '<div id="m365-chat-editor-target-element" contenteditable="true"><p><br></p></div>' +
    '<div data-content="user-message">hello</div><article><div data-testid="markdown-reply"><p>reply</p></div>' +
    '<button aria-label="Copy response"></button></article></body></html>'
  );
  Object.defineProperty(HTMLElement.prototype, "getClientRects", {value: () => [{}], configurable: true});
  try {
    const view = (action = "read") => runInNewContext("(" + inspectCopilot.toString() + ")(...args)", {
      document, URL, location: url, HTMLTextAreaElement, Node, __name: (v: unknown) => v,
      args: [selectors, "https://m365.cloud.microsoft/chat", "owner@example.invalid", action, "hello"],
    });
    const mode = document.querySelector('[role=tab]')!;
    mode.setAttribute("aria-selected", "false");
    assert.equal(view("loading").pending, "WORK_MODE_REQUIRED");
    mode.setAttribute("aria-selected", "true");
    const identity = document.querySelector("[data-account-email]")!;
    identity.remove();
    assert.equal(view("loading").pending, "ACCOUNT_MISMATCH");
    document.body.append(identity, identity.cloneNode(true));
    assert.equal(view("loading").pending, "AMBIGUOUS_SELECTOR");
    document.body.lastElementChild!.remove();
    assert.equal(view("loading").ready, true);
    assert.equal(view().input, "");
    assert.equal(view("focus").error, undefined);
    const editor = document.querySelector("[contenteditable]")!;
    editor.textContent = "\u200B\uFEFF ";
    assert.equal(view().input, "");
    editor.textContent = "draft";
    assert.equal(view("focus").error, "INPUT_NOT_EMPTY");
    assert.equal(view().answerText, "reply");
    assert.equal(view().copyReady, true);
    assert.equal(view().userMatches, true);
    assert.equal(view().conversation, "demo");
    document.querySelector("[data-testid=markdown-reply]")!.insertAdjacentHTML("beforeend", '<div role="alert">使用上限</div>');
    assert.equal(view().error, undefined);
    document.body.insertAdjacentHTML("beforeend", '<div role="alert">使用上限に達しました</div>');
    assert.equal(view().error, "COPILOT_LIMIT");
    assert.equal(view("response").error, undefined);
    assert.equal(view("response").banner, "COPILOT_LIMIT");
    url.pathname = "/another-app";
    assert.equal(view().error, "TARGET_MISMATCH");
  } finally {
    Reflect.deleteProperty(HTMLElement.prototype, "getClientRects");
  }
});

test("CDP startup distinguishes a refused port from an invalid profile response", async (t) => {
  const settings = settingsSchema.parse({});
  const refused = Object.assign(new Error("refused"), { code: "ECONNREFUSED" });
  const fetchMock = t.mock.method(globalThis, "fetch", async () => {
    throw new TypeError("fetch failed", { cause: refused });
  });
  await assert.rejects(CDP.targets(settings), { message: "CDP_OFFLINE", status: 503, cause: refused });
  fetchMock.mock.mockImplementation(async () => new Response("{}"));
  await assert.rejects(CDP.targets(settings), { message: "CDP_PROFILE_MISMATCH" });
});
