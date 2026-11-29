import { test } from "node:test";
import assert from "node:assert/strict";
import { runInNewContext } from "node:vm";
import { settingsSchema } from "@hub/contracts";
import { CDP } from "../apps/server/src/cdp/client";
import { chat } from "../apps/server/src/cdp/copilot";

test("tab selection ignores other paths and reports duplicate registered tabs", async (t) => {
  const s = settingsSchema.parse({ account: "owner" });
  const target = { url: s.copilotUrl, type: "page", webSocketDebuggerUrl: "" };
  const list = [
    target,
    { ...target, url: s.copilotUrl + "/conversation" },
    { ...target, url: s.copilotUrl + "other" },
  ];
  assert.equal(CDP.matches(list, s.copilotUrl).length, 2);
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
        conversation: [button],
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
  assert.equal(clicks, 1);
  assert.match(result.html, /final/);
  assert.ok(reads >= 10);
});
