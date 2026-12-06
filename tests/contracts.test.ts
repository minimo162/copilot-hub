import { describe, test } from "node:test";
import assert from "node:assert/strict";
import {
  ACCOUNT_KINDS,
  ATTACH_EXTENSIONS,
  ATTACH_LIMITS,
  CANONICAL_FILES,
  CONCURRENCY,
  COPILOT_SURFACE_HOSTS,
  MAX_MEMORY_PROPOSALS,
  MAX_ROUNDS,
  MAX_TASKS,
  MODEL_KEYS,
  MSG_LABELS,
  NOTE_CODES,
  TURN_REASONS,
  integrateLabel,
  sameCopilotSurface,
  TURN_STEPS,
  conflictResolve,
  eventSchemas,
  events,
  integrateEnvelope,
  manualProposal,
  manualResponse,
  memoryDecision,
  memoryProposalItem,
  memoryProposalsSchema,
  newRun,
  planEnvelope,
  runCancel,
  settingsPatchSchema,
  settingsSchema,
  turnDecision,
  validatePlan,
  validateTaskGraph,
  type PlanEnvelope,
  type RunView,
} from "@hub/contracts";
import {
  DRIVER_FAULT_CODES,
  type CopilotDriver,
  type DriverFaultCode,
  type MemoryPort,
} from "../apps/server/src/ports";

const makeTask = (id: string, overrides: Record<string, unknown> = {}) => ({
  id,
  title: `タスク ${id}`,
  model: "opus",
  prompt: `${id} を実行してください`,
  attachments: [],
  dependsOn: [],
  ...overrides,
});

describe("constants & ports", () => {
  test("core v1.0.0 constants match CONTRACT", () => {
    assert.deepEqual(ATTACH_LIMITS, {
      maxFiles: 10,
      maxFileBytes: 50 * 1024 * 1024,
      maxTotalBytes: 200 * 1024 * 1024,
    });
    assert.ok(ATTACH_EXTENSIONS.length > 0);
    assert.ok(ATTACH_EXTENSIONS.includes(".pdf"));
    assert.deepEqual(MODEL_KEYS, ["opus", "sonnet", "gpt", "auto"]);
    assert.deepEqual(TURN_STEPS, [
      "launch",
      "model",
      "attach",
      "send",
      "generate",
      "collect",
    ]);
    assert.deepEqual(CANONICAL_FILES, [
      "RULES.md",
      "CONTEXT.md",
      "INDEX.md",
      "METHODS.md",
    ]);
    assert.deepEqual(CONCURRENCY, { min: 2, max: 4, default: 3 });
    assert.equal(MAX_TASKS, 8);
    assert.equal(MAX_ROUNDS, 2);
    assert.equal(MAX_MEMORY_PROPOSALS, 8);
    assert.equal(DRIVER_FAULT_CODES.length, 19);
    assert.ok((DRIVER_FAULT_CODES as readonly string[]).includes("DUPLICATE_TABS"));
    // ドライバーの Fault コードはすべて reason 理由コード（TURN_REASONS）に含まれる
    for (const code of DRIVER_FAULT_CODES) {
      assert.ok((TURN_REASONS as readonly string[]).includes(code), code);
    }
    for (const code of ["MANUAL", "RESTARTED", "ABANDONED", "PARTIAL_INTEGRATE", "ALL_WORKERS_FAILED", "DEPENDENCY_FAILED"]) {
      assert.ok((TURN_REASONS as readonly string[]).includes(code), code);
    }
    assert.ok(NOTE_CODES.includes("REDELEGATE_RENUMBERED"));
    assert.ok(NOTE_CODES.includes("REDELEGATE_FORCED_FINAL"));
    assert.deepEqual(MSG_LABELS, { user: "user", plan: "plan", final: "final" });
    assert.equal(integrateLabel(2), "integrate-2");
    const sampleFault: DriverFaultCode = DRIVER_FAULT_CODES[0];
    assert.equal(sampleFault, "CANCELLED");
  });

  test("ports interfaces are structurally usable without runtime code", () => {
    const driver: CopilotDriver = {
      status: async () => ({ state: "ready", target: "127.0.0.1:9222" }),
      open: async (kind) => ({
        kind,
        turn: async (req) => ({
          html: "<p>ok</p>",
          conversation: "conv-1",
          modelUsed: req.model,
        }),
        close: async () => {},
      }),
      exhausted: () => [],
      closeAllWorkers: async () => 0,
    };
    const memory: MemoryPort = {
      inject: () => ({ text: "", refs: [] }),
      registerProposals: () => [],
    };
    assert.equal(typeof driver.open, "function");
    assert.equal(typeof memory.inject, "function");
  });
});

describe("planEnvelope & validatePlan", () => {
  test("accepts valid direct plan with and without memory_proposals", () => {
    const parsed = planEnvelope.parse({
      hub: 1,
      run: "run-1",
      mode: "direct",
      memory_proposals: [
        {
          target: "CONTEXT.md",
          category: "決定",
          op: "add",
          line: "方針 A を採用する",
          reason: "合意したため",
        },
      ],
    });
    assert.equal(parsed.mode, "direct");
    assert.equal(parsed.memory_proposals.length, 1);

    const omitted = planEnvelope.parse({
      hub: 1,
      run: "run-2",
      mode: "direct",
    });
    assert.equal(omitted.mode, "direct");
    assert.deepEqual(omitted.memory_proposals, []);

    const validated = validatePlan(parsed, ["a.pdf"]);
    assert.equal(validated.ok, true);
    assert.deepEqual(validated.droppedAttachments, []);
  });

  test("accepts valid delegate plan with diamond DAG and sanitizes unknown attachments", () => {
    const parsed = planEnvelope.parse({
      hub: 1,
      run: "run-3",
      mode: "delegate",
      concurrency: 3,
      tasks: [
        makeTask("T1", { attachments: ["spec.pdf", "ghost.pdf"] }),
        makeTask("T2", { model: "sonnet", dependsOn: ["T1"] }),
        makeTask("T3", { model: "gpt", dependsOn: ["T1"] }),
        makeTask("T4", { model: "auto", dependsOn: ["T2", "T3"] }),
      ],
    });
    assert.equal(parsed.mode, "delegate");
    assert.equal(parsed.tasks.length, 4);

    const validated = validatePlan(parsed, ["spec.pdf", "notes.md"]);
    assert.equal(validated.ok, true);
    assert.equal(validated.plan.mode, "delegate");
    assert.deepEqual(validated.plan.tasks[0].attachments, ["spec.pdf"]);
    assert.deepEqual(validated.droppedAttachments, [
      { taskId: "T1", name: "ghost.pdf" },
    ]);
  });

  test("rejects duplicate task ids", () => {
    const res = planEnvelope.safeParse({
      hub: 1,
      run: "run-dup",
      mode: "delegate",
      concurrency: 2,
      tasks: [makeTask("T1"), makeTask("T1")],
    });
    assert.equal(res.success, false);

    const issues = validateTaskGraph([
      {
        id: "T1",
        title: "A",
        model: "opus",
        prompt: "p",
        attachments: [],
        dependsOn: [],
      },
      {
        id: "T1",
        title: "B",
        model: "opus",
        prompt: "p",
        attachments: [],
        dependsOn: [],
      },
    ]);
    assert.ok(issues.some((i) => i.code === "DUPLICATE_TASK_ID"));
  });

  test("rejects unknown dependsOn and self dependency", () => {
    const unknownRes = planEnvelope.safeParse({
      hub: 1,
      run: "run-unk",
      mode: "delegate",
      concurrency: 2,
      tasks: [makeTask("T1", { dependsOn: ["T9"] })],
    });
    assert.equal(unknownRes.success, false);

    const selfRes = planEnvelope.safeParse({
      hub: 1,
      run: "run-self",
      mode: "delegate",
      concurrency: 2,
      tasks: [makeTask("T1", { dependsOn: ["T1"] })],
    });
    assert.equal(selfRes.success, false);

    const selfIssues = validateTaskGraph([
      {
        id: "T1",
        title: "A",
        model: "auto",
        prompt: "p",
        attachments: [],
        dependsOn: ["T1"],
      },
    ]);
    assert.ok(selfIssues.some((i) => i.code === "SELF_DEPENDENCY"));
  });

  test("rejects cyclic dependencies (2-node and 3-node)", () => {
    const cycle2 = planEnvelope.safeParse({
      hub: 1,
      run: "run-c2",
      mode: "delegate",
      concurrency: 2,
      tasks: [
        makeTask("T1", { dependsOn: ["T2"] }),
        makeTask("T2", { dependsOn: ["T1"] }),
      ],
    });
    assert.equal(cycle2.success, false);

    const cycle3 = planEnvelope.safeParse({
      hub: 1,
      run: "run-c3",
      mode: "delegate",
      concurrency: 3,
      tasks: [
        makeTask("T1", { dependsOn: ["T3"] }),
        makeTask("T2", { dependsOn: ["T1"] }),
        makeTask("T3", { dependsOn: ["T2"] }),
      ],
    });
    assert.equal(cycle3.success, false);

    const directCheck = validatePlan(
      {
        hub: 1,
        run: "run-c3",
        mode: "delegate",
        concurrency: 3,
        tasks: [
          {
            id: "T1",
            title: "1",
            model: "opus",
            prompt: "p",
            attachments: [],
            dependsOn: ["T2"],
          },
          {
            id: "T2",
            title: "2",
            model: "opus",
            prompt: "p",
            attachments: [],
            dependsOn: ["T1"],
          },
        ],
      } satisfies PlanEnvelope,
      [],
    );
    assert.equal(directCheck.ok, false);
    assert.ok(directCheck.issues.some((i) => i.code === "CYCLIC_DEPENDENCY"));
  });

  test("rejects out-of-range concurrency and invalid task counts (0 and 9)", () => {
    for (const badConcurrency of [0, 1, 2.5, 5, -1]) {
      const res = planEnvelope.safeParse({
        hub: 1,
        run: "run-conc",
        mode: "delegate",
        concurrency: badConcurrency,
        tasks: [makeTask("T1")],
      });
      assert.equal(res.success, false, `concurrency=${badConcurrency} should fail`);
    }

    const zeroTasks = planEnvelope.safeParse({
      hub: 1,
      run: "run-0",
      mode: "delegate",
      concurrency: 2,
      tasks: [],
    });
    assert.equal(zeroTasks.success, false);

    const nineTasks = planEnvelope.safeParse({
      hub: 1,
      run: "run-9",
      mode: "delegate",
      concurrency: 4,
      tasks: Array.from({ length: 9 }, (_, i) => makeTask(`T${i + 1}`)),
    });
    assert.equal(nineTasks.success, false);

    const eightTasks = planEnvelope.safeParse({
      hub: 1,
      run: "run-8",
      mode: "delegate",
      concurrency: 4,
      tasks: Array.from({ length: 8 }, (_, i) => makeTask(`T${i + 1}`)),
    });
    assert.equal(eightTasks.success, true);
  });

  test("rejects invalid task id format", () => {
    for (const badId of ["T0", "T01", "T100", "W1", "1"]) {
      const res = planEnvelope.safeParse({
        hub: 1,
        run: "run-id",
        mode: "delegate",
        concurrency: 2,
        tasks: [makeTask(badId)],
      });
      assert.equal(res.success, false, `id=${badId} should fail`);
    }
  });
});

describe("integrateEnvelope", () => {
  test("accepts final and redelegate envelopes", () => {
    const fin = integrateEnvelope.parse({
      hub: 1,
      run: "run-1",
      action: "final",
      memory_proposals: [
        {
          target: "INDEX.md",
          category: "場所",
          op: "update",
          match: "旧パス",
          line: "新パスへ移行済み",
          reason: "場所が変わったため",
        },
      ],
    });
    assert.equal(fin.action, "final");
    assert.equal(fin.memory_proposals.length, 1);

    const redel = integrateEnvelope.parse({
      hub: 1,
      run: "run-1",
      action: "redelegate",
      tasks: [makeTask("T1", { model: "sonnet" })],
    });
    assert.equal(redel.action, "redelegate");
    assert.equal(redel.tasks.length, 1);
  });

  test("rejects invalid redelegate task graph and >8 tasks", () => {
    const cyc = integrateEnvelope.safeParse({
      hub: 1,
      run: "run-1",
      action: "redelegate",
      tasks: [
        makeTask("T1", { dependsOn: ["T2"] }),
        makeTask("T2", { dependsOn: ["T1"] }),
      ],
    });
    assert.equal(cyc.success, false);

    const tooMany = integrateEnvelope.safeParse({
      hub: 1,
      run: "run-1",
      action: "redelegate",
      tasks: Array.from({ length: 9 }, (_, i) => makeTask(`T${i + 1}`)),
    });
    assert.equal(tooMany.success, false);
  });
});

describe("memory proposals & decisions", () => {
  test("validates add/update items and enforces limits", () => {
    const addOk = memoryProposalItem.parse({
      target: "METHODS.md",
      category: "手順",
      op: "add",
      line: "手順の要点",
      reason: "再現性があるため",
    });
    assert.equal(addOk.op, "add");

    const updateOk = memoryProposalItem.parse({
      target: "RULES.md",
      category: "ルール",
      op: "update",
      match: "旧ルール",
      line: "新ルール",
      reason: "改定",
    });
    assert.equal(updateOk.op, "update");

    // update without match fails
    assert.equal(
      memoryProposalItem.safeParse({
        target: "RULES.md",
        category: "ルール",
        op: "update",
        line: "新ルール",
        reason: "改定",
      }).success,
      false,
    );

    // non-canonical target fails
    assert.equal(
      memoryProposalItem.safeParse({
        target: "OTHER.md",
        category: "メモ",
        op: "add",
        line: "内容",
      }).success,
      false,
    );

    // multiline line fails
    assert.equal(
      memoryProposalItem.safeParse({
        target: "CONTEXT.md",
        category: "メモ",
        op: "add",
        line: "1行目\n2行目",
      }).success,
      false,
    );

    // category > 12 chars fails
    assert.equal(
      memoryProposalItem.safeParse({
        target: "CONTEXT.md",
        category: "あ".repeat(13),
        op: "add",
        line: "内容",
      }).success,
      false,
    );

    // > 8 proposals fails
    const nine = Array.from({ length: 9 }, (_, i) => ({
      target: "CONTEXT.md",
      category: "記録",
      op: "add",
      line: `項目 ${i + 1}`,
      reason: "記録",
    }));
    assert.equal(memoryProposalsSchema.safeParse(nine).success, false);
  });

  test("validates manualProposal and memoryDecision", () => {
    const hash = "a".repeat(64);
    const mp = manualProposal.parse({
      target: "CONTEXT.md",
      baseHash: hash,
      proposedText: "# 現状\n- 2026-12-06 【記録】更新\n",
    });
    assert.equal(mp.target, "CONTEXT.md");

    assert.equal(
      manualProposal.safeParse({
        target: "CONTEXT.md",
        baseHash: "not-a-hash",
        proposedText: "x",
      }).success,
      false,
    );

    const md = memoryDecision.parse({
      decision: "approve",
      expectedHash: hash,
      items: [{ index: 0, line: "修正済みの行", op: "add" }],
    });
    assert.equal(md.decision, "approve");
    assert.equal(md.items?.length, 1);
  });
});

describe("settingsSchema (v0.2.0 backward compatibility)", () => {
  test("fills defaults for empty object and legacy v0.2.0 / v1.0.0 saved settings", () => {
    const fromEmpty = settingsSchema.parse({});
    assert.deepEqual(fromEmpty, {
      automation: false,
      accountKind: "work",
      account: "",
      copilotUrl: "https://m365.cloud.microsoft/chat",
      cdpPort: 9222,
      defaultConcurrency: 3,
      site: "",
      library: "Shared Documents",
      baseFolder: "",
    });

    // Legacy v0.2.0 / v1.0.0 payload missing defaultConcurrency / accountKind + extra obsolete key
    const fromLegacy = settingsSchema.parse({
      automation: true,
      site: "https://example.invalid/sites/team",
      account: "user-placeholder",
      library: "Shared Documents",
      baseFolder: "memory",
      copilotUrl: "https://copilot.cloud.microsoft/chat",
      cdpPort: 9223,
      legacyRemovedOption: "should-be-stripped",
    });
    assert.equal(fromLegacy.accountKind, "work");
    assert.equal(fromLegacy.defaultConcurrency, 3);
    assert.equal(fromLegacy.automation, true);
    assert.equal(fromLegacy.cdpPort, 9223);
    assert.equal("legacyRemovedOption" in fromLegacy, false);

    // accountKind patch accepts work / personal and rejects invalid values
    assert.deepEqual(ACCOUNT_KINDS, ["work", "personal"]);
    assert.equal(settingsPatchSchema.parse({ accountKind: "personal" }).accountKind, "personal");
    assert.equal(settingsPatchSchema.parse({ accountKind: "work" }).accountKind, "work");
    assert.equal(settingsPatchSchema.safeParse({ accountKind: "enterprise" }).success, false);
  });

  test("sameCopilotSurface matches m365 <-> copilot.cloud and keeps www.microsoft365.com exact", () => {
    assert.deepEqual(COPILOT_SURFACE_HOSTS, [
      "m365.cloud.microsoft",
      "copilot.cloud.microsoft",
    ]);
    assert.equal(
      sameCopilotSurface(
        "https://m365.cloud.microsoft/chat",
        "https://copilot.cloud.microsoft/chat?es=SSR&redirfrom=mcmToCcm",
      ),
      true,
    );
    assert.equal(
      sameCopilotSurface(
        "https://copilot.cloud.microsoft/chat/conversation/4c510778-c225-48e6-8acd-4c76412b6ca9",
        "https://m365.cloud.microsoft/chat",
      ),
      true,
    );
    assert.equal(
      sameCopilotSurface(
        "https://www.microsoft365.com/chat",
        "https://www.microsoft365.com/home",
      ),
      true,
    );
    assert.equal(
      sameCopilotSurface(
        "https://www.microsoft365.com/chat",
        "https://copilot.cloud.microsoft/chat",
      ),
      false,
    );
    assert.equal(
      sameCopilotSurface(
        "http://m365.cloud.microsoft/chat",
        "https://copilot.cloud.microsoft/chat",
      ),
      false,
    );
    assert.equal(
      sameCopilotSurface(
        "https://m365.cloud.microsoft/chat",
        "https://copilot.cloud.microsoft:8443/chat",
      ),
      false,
    );
    assert.equal(sameCopilotSurface("about:blank", "about:blank"), false);
    assert.equal(sameCopilotSurface("not-a-url", "https://m365.cloud.microsoft/chat"), false);
  });

  test("rejects disallowed copilotUrl, invalid site, invalid defaultConcurrency, and unknown patch keys", () => {
    assert.equal(
      settingsSchema.safeParse({ copilotUrl: "https://evil.invalid/chat" })
        .success,
      false,
    );
    assert.equal(
      settingsSchema.safeParse({
        site: "https://example.invalid/sites/team?foo=1",
      }).success,
      false,
    );
    assert.equal(
      settingsSchema.safeParse({ defaultConcurrency: 5 }).success,
      false,
    );
    assert.equal(
      settingsPatchSchema.safeParse({ unknownField: true }).success,
      false,
    );
  });
});

describe("API request schemas & SSE events", () => {
  test("validates newRun, runCancel, turnDecision, manualResponse, conflictResolve", () => {
    const runReq = newRun.parse({
      clientRequestId: "req-1",
      text: "議事録を整理して",
    });
    assert.equal(runReq.modelPreference, "assign");
    assert.deepEqual(runReq.attachmentIds, []);
    assert.equal(runReq.concurrency, undefined);

    assert.equal(
      newRun.safeParse({ clientRequestId: "req-2", text: "   " }).success,
      false,
    );
    assert.equal(
      newRun.safeParse({
        clientRequestId: "req-3",
        text: "要約して",
        attachmentIds: Array.from({ length: 11 }, (_, i) => `a${i}`),
      }).success,
      false,
    );

    assert.equal(runCancel.parse({ version: 1 }).version, 1);
    assert.equal(
      turnDecision.parse({ version: 2, decision: "integrate_partial" })
        .decision,
      "integrate_partial",
    );
    assert.equal(
      manualResponse.parse({ version: 2, text: "手動回答" }).text,
      "手動回答",
    );
    assert.equal(
      conflictResolve.parse({
        choice: "local",
        expectedHash: "abc",
        etag: "",
      }).choice,
      "local",
    );
  });

  test("SSE events match CONTRACT §6 and omit legacy Teams/approval events", () => {
    assert.deepEqual(events, [
      "thread.updated",
      "run.snapshot",
      "message.snapshot",
      "attachment.updated",
      "memory.proposal",
      "memory.changed",
      "sync.status",
      "cdp.status",
      "settings.changed",
    ]);

    const runView: RunView = {
      id: "run-1",
      threadId: "th-1",
      clientRequestId: "req-1",
      text: "テスト",
      status: "running",
      phase: "workers",
      mode: "delegate",
      round: 1,
      version: 2,
      concurrency: 3,
      modelPreference: "assign",
      planRepaired: false,
      degraded: null,
      reason: "",
      attachments: [{ name: "a.pdf", size: 1024 }],
      turns: [
        {
          turnId: "plan",
          kind: "plan",
          round: 1,
          status: "done",
          step: "collect",
          model: "auto",
          modelUsed: "auto",
          attempt: 1,
          startedAt: 1000,
          finishedAt: 2000,
          progress: "",
          reason: "",
          notes: [],
        },
      ],
      tasks: [
        {
          id: "T1",
          worker: "W1",
          title: "調査",
          model: "opus",
          modelUsed: "opus",
          status: "running",
          step: "generate",
          attempt: 1,
          startedAt: 2000,
          finishedAt: null,
          progress: "推論 12 秒",
          notes: [],
          attachments: ["a.pdf"],
          dependsOn: [],
          reason: "",
        },
      ],
      notes: [],
      memory: [
        {
          name: "canonical/RULES.md",
          hash: "a".repeat(64),
          lines: 10,
          total: 10,
          truncated: false,
        },
      ],
      createdAt: 900,
      startedAt: 1000,
      finishedAt: null,
    };

    assert.equal(
      eventSchemas["run.snapshot"].safeParse({
        v: 1,
        threadId: "th-1",
        runId: "run-1",
        run: runView,
      }).success,
      true,
    );

    // TaskView.windowOpened: optional boolean (v1.0.0 omitted, v1.0.1 true/false)
    assert.equal(
      eventSchemas["run.snapshot"].safeParse({
        v: 1,
        threadId: "th-1",
        runId: "run-1",
        run: {
          ...runView,
          tasks: [{ ...runView.tasks[0], windowOpened: true }],
        },
      }).success,
      true,
    );
    assert.equal(
      eventSchemas["run.snapshot"].safeParse({
        v: 1,
        threadId: "th-1",
        runId: "run-1",
        run: {
          ...runView,
          tasks: [{ ...runView.tasks[0], windowOpened: "yes" as unknown as boolean }],
        },
      }).success,
      false,
    );

    // RunView must not leak full prompt or worker output
    assert.equal(
      eventSchemas["run.snapshot"].safeParse({
        v: 1,
        threadId: "th-1",
        runId: "run-1",
        run: { ...runView, prompt: "secret" },
      }).success,
      false,
    );

    assert.equal(
      eventSchemas["message.snapshot"].safeParse({
        v: 1,
        threadId: "th-1",
        runId: "run-1",
        messageId: "m-1",
        revision: 1,
        role: "assistant",
        label: "W1",
        text: "回答",
      }).success,
      true,
    );

    assert.equal(
      eventSchemas["cdp.status"].safeParse({ v: 1, state: "ready" }).success,
      true,
    );
    assert.equal(
      eventSchemas["cdp.status"].safeParse({ v: 1, state: "invalid_state" })
        .success,
      false,
    );
    assert.equal(
      eventSchemas["settings.changed"].safeParse({ v: 1 }).success,
      true,
    );
    assert.equal(
      eventSchemas["settings.changed"].safeParse({ v: 2 }).success,
      false,
    );
  });
});
