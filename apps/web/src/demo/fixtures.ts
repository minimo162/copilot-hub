/** 開発用デモの fixture（架空の内容のみ。会社名・実在ドメイン・メールアドレス・個人情報なし）
 *  main.tsx から import.meta.env.DEV のときだけ動的 import される。本番バンドルには入らない。 */

import type {
  DiffPart,
  MemoryFileResponse,
  MemoryOverview,
  MemoryProposal,
  ModelKey,
  Msg,
  RunNote,
  RunView,
  TaskView,
  ThreadSummary,
  TurnStatus,
  TurnStep,
  TurnView,
  Conflict,
  Settings,
  HealthAuthenticated,
  MemoryListResponse,
} from "@hub/contracts";

/** 撮影を決定的にするための固定時刻（2026-12-06 10:48 ローカル） */
export const DEMO_NOW = new Date(2026, 11, 6, 10, 48, 0).getTime();
const at = (h: number, m: number, s = 0) => new Date(2026, 11, 6, h, m, s).getTime();
const HASH = "0".repeat(64);

export const THREADS: ThreadSummary[] = [
  { id: "th-weekly", title: "週次定例のまとめと、提案書ドラフトとの食い違いの確認（12/5 開催分・見積比較を含む）", created: at(10, 41), activeStatus: null },
  { id: "th-direct", title: "経費精算の締め日を確認", created: at(9, 58), activeStatus: null },
  { id: "th-research", title: "新しい勤怠ツールの比較", created: at(9, 12), activeStatus: "queued" },
  { id: "th-minutes", title: "11 月の振り返り会の議事録", created: new Date(2026, 11, 5, 16, 20).getTime(), activeStatus: null },
  { id: "th-plan", title: "来期の研修計画のたたき台", created: new Date(2026, 11, 4, 11, 5).getTime(), activeStatus: null },
  { id: "th-faq", title: "社内 FAQ の言い回しを揃える", created: new Date(2026, 11, 2, 14, 40).getTime(), activeStatus: null },
];

function note(code: RunNote["code"], text: string, t = at(10, 44)): RunNote {
  return { code, text, at: t };
}

export function task(
  id: string,
  title: string,
  model: ModelKey,
  status: TurnStatus,
  opts: Partial<TaskView> & { step?: TurnStep | null } = {},
): TaskView {
  const n = Number(id.slice(1));
  return {
    id,
    worker: `W${n}`,
    title,
    model,
    modelUsed: status === "waiting" || status === "queued" ? null : model,
    status,
    step: status === "done" ? "collect" : status === "waiting" || status === "queued" ? null : "generate",
    attempt: 1,
    startedAt: status === "waiting" || status === "queued" ? null : at(10, 43, 10),
    finishedAt: status === "done" || status === "failed" ? at(10, 44, 22) : null,
    progress: "",
    notes: [],
    attachments: [],
    dependsOn: [],
    reason: "",
    // 自動で動いたタスクはワーカー窓を開いている（未開始・順番待ちは開いていない）。手動のタスクは各状態で外す
    windowOpened: status === "waiting" || status === "queued" ? undefined : true,
    ...opts,
  };
}

function turn(turnId: string, kind: TurnView["kind"], status: TurnStatus, opts: Partial<TurnView> = {}): TurnView {
  return {
    turnId,
    kind,
    round: 1,
    status,
    step: status === "done" ? "collect" : status === "running" ? "generate" : null,
    model: "auto",
    modelUsed: status === "waiting" ? null : "auto",
    attempt: 1,
    startedAt: status === "waiting" ? null : at(10, 42, 10),
    finishedAt: status === "done" ? at(10, 43, 0) : null,
    progress: "",
    reason: "",
    notes: [],
    ...opts,
  };
}

const ASK =
  "添付の定例の文字起こしと見積比較から、決定事項と ToDo をまとめて。提案書ドラフトと食い違いがないかも見て、問題があれば指摘して。";
const FILES = ["定例MTG_文字起こし_2026-12-05_第48回_営業企画部定例.txt", "見積比較.xlsx", "提案書_ドラフト_v3.pdf"];
const FILE_SIZES = [48_213, 31_744, 1_284_096];
export const FILE_META = FILES.map((name, i) => ({ name, size: FILE_SIZES[i] }));

export function run(id: string, opts: Partial<RunView> = {}): RunView {
  return {
    id,
    threadId: "th-weekly",
    clientRequestId: `c-${id}`,
    text: ASK,
    status: "done",
    phase: "done",
    mode: "delegate",
    round: 1,
    version: 12,
    concurrency: 3,
    modelPreference: "assign",
    planRepaired: false,
    degraded: null,
    reason: "",
    attachments: FILE_META,
    turns: [turn("plan", "plan", "done"), turn("integrate-1", "integrate", "done", { startedAt: at(10, 44, 30), finishedAt: at(10, 45, 0) })],
    tasks: doneTasks(),
    notes: [],
    memory: [
      { name: "canonical/CONTEXT.md", hash: HASH, lines: 6, total: 24, truncated: false },
      { name: "canonical/RULES.md", hash: HASH, lines: 18, total: 18, truncated: false },
    ],
    createdAt: at(10, 42),
    startedAt: at(10, 42, 10),
    finishedAt: at(10, 44, 58),
    ...opts,
  };
}

export function doneTasks(): TaskView[] {
  return [
    task("T1", "決定事項・ToDo の抽出", "opus", "done", { attachments: [FILES[0]], startedAt: at(10, 43, 0), finishedAt: at(10, 44, 12) }),
    task("T2", "見積 3 社の比較整理", "sonnet", "done", { attachments: [FILES[1]], startedAt: at(10, 43, 0), finishedAt: at(10, 44, 31) }),
    task("T3", "提案書ドラフトとの食い違い確認", "gpt", "done", {
      modelUsed: "auto",
      attachments: [FILES[2], FILES[0]],
      startedAt: at(10, 43, 0),
      finishedAt: at(10, 45, 4),
      notes: [note("MODEL_FALLBACK", "上限バナーを検知 → auto に切り替えて再送（1 回）")],
    }),
    task("T4", "統合前レビュー（T1〜T3 の整合）", "auto", "done", { dependsOn: ["T1", "T2", "T3"], startedAt: at(10, 45, 6), finishedAt: at(10, 45, 44) }),
  ];
}

export function runningTasks(): TaskView[] {
  return [
    task("T1", "決定事項・ToDo の抽出", "opus", "done", { attachments: [FILES[0]], startedAt: at(10, 43, 0), finishedAt: at(10, 44, 12) }),
    task("T2", "見積 3 社の比較整理", "sonnet", "running", {
      attachments: [FILES[1]],
      step: "generate",
      progress: "推論 42 秒",
      startedAt: at(10, 46, 52),
    }),
    task("T3", "提案書ドラフトとの食い違い確認", "gpt", "retrying", {
      modelUsed: "auto",
      step: "model",
      attachments: [FILES[2], FILES[0]],
      startedAt: at(10, 47, 9),
      notes: [note("MODEL_FALLBACK", "上限バナーを検知 → auto に切り替えて再送中")],
    }),
    task("T4", "統合前レビュー（T1〜T3 の整合）", "auto", "waiting", { dependsOn: ["T1", "T2", "T3"] }),
  ];
}

export const ANSWER = `決定事項 3 件と ToDo 3 件をまとめました。提案書ドラフトに、確認が必要な食い違いが 1 点あります。

### 決定事項
- 見積は B 社で内定 [W1][W2]
- 正式発注は 12/12 の定例で確定 [W1]
- 提案書の納期表記を「1 月末」に統一 [W1][W3]

### ToDo
| 担当 | 内容 | 期限 | 根拠 |
|---|---|---|---|
| 営業 | 提案書の金額を B 社の最新額に修正 | 12/9 | [W2][W3] |
| 購買 | B 社へ発注準備の連絡 | 12/10 | [W1] |
| 自分 | 12/12 定例の議題に正式発注を追加 | 12/11 | [W1] |

### 確認が必要な点
- **要確認** 提案書ドラフトの金額が、見積比較の B 社最新額と一致していません。[W2][W3]

W4 のレビューで、T1〜T3 の結果に矛盾がないことを確認しています。[W4]`;

export const PAST_ANSWER = `先週の定例の決定事項は 2 件です。

- 見積の依頼先を A 社・B 社・C 社の 3 社に絞る [W1]
- 次回までに各社の納期を確認する [W2]`;

export function msg(runId: string, text: string, label = "final", revision = 3): Msg {
  return { id: `m-${runId}-${label}`, threadId: "th-weekly", runId, role: "assistant", label, text, revision };
}

function contextDiff(): DiffPart[] {
  return [
    { value: "# CONTEXT\n\nいまの状況・進行中の案件・決定を 1 行 1 事実で記録する。\n\n## 進行中\n", added: false, removed: false, count: 5 },
    { value: "- 2026-12-04 【案件】提案書ドラフトを営業と作成中（納期は 1 月末）\n", added: false, removed: false, count: 1 },
    {
      value: "- 2026-12-06 【決定】見積は B 社で内定。正式発注は 12/12 の定例で確定\n- 2026-12-06 【決定】提案書の納期表記は「1 月末」に統一\n",
      added: true,
      removed: false,
      count: 2,
    },
    { value: "- 2026-12-02 【状況】週次定例は火曜 10:00 から 30 分\n- 2026-11-30 【状況】見積は A 社・B 社・C 社の 3 社\n", added: false, removed: false, count: 2 },
  ];
}

export function proposal(id: string, opts: Partial<MemoryProposal> = {}): MemoryProposal {
  return {
    id,
    source: "run",
    runId: "r-now",
    threadId: "th-weekly",
    target: "CONTEXT.md",
    fileName: "canonical/CONTEXT.md",
    inboxFile: "inbox/2026-12-06_desk-01.md",
    items: [
      {
        index: 0,
        target: "CONTEXT.md",
        category: "決定",
        op: "add",
        line: "見積は B 社で内定。正式発注は 12/12 の定例で確定",
        formattedLine: "- 2026-12-06 【決定】見積は B 社で内定。正式発注は 12/12 の定例で確定",
        reason: "今回の定例で確定したため",
        conflict: false,
      },
      {
        index: 1,
        target: "CONTEXT.md",
        category: "決定",
        op: "add",
        line: "提案書の納期表記は「1 月末」に統一",
        formattedLine: "- 2026-12-06 【決定】提案書の納期表記は「1 月末」に統一",
        reason: "W1 と W3 の両方で同じ結論になったため",
        conflict: false,
      },
    ],
    base: "",
    baseHash: HASH,
    proposedText: "",
    expectedHash: HASH,
    diff: contextDiff(),
    status: "pending",
    conflict: false,
    createdAt: at(10, 45, 1),
    decidedAt: null,
    ...opts,
  };
}

export function rulesProposal(): MemoryProposal {
  return proposal("p-rules", {
    target: "RULES.md",
    fileName: "canonical/RULES.md",
    items: [
      {
        index: 0,
        target: "RULES.md",
        category: "文体",
        op: "update",
        match: "議事録は箇条書き",
        line: "議事録は「決定・ToDo・要確認」の 3 見出しで箇条書き",
        formattedLine: "- 2026-12-06 【文体】議事録は「決定・ToDo・要確認」の 3 見出しで箇条書き",
        reason: "今回の回答の形が使いやすかったため",
        conflict: true,
        conflictReason: "「議事録は箇条書き」に一致する行が 2 行あり、更新する行を 1 行に特定できません。",
      },
    ],
    diff: [
      { value: "## 書き方\n- 2026-11-20 【文体】です・ます調で簡潔に\n", added: false, removed: false, count: 2 },
    ],
  });
}

export const MEMORY_FILES: Record<string, MemoryFileResponse> = {
  "canonical/CONTEXT.md": {
    name: "canonical/CONTEXT.md",
    hash: HASH,
    updated: new Date(2026, 11, 6, 9, 12).toISOString(),
    text: [
      "# CONTEXT",
      "",
      "いまの状況・進行中の案件・決定を 1 行 1 事実で記録する。",
      "",
      "## 進行中",
      "- 2026-12-04 【案件】提案書ドラフトを営業と作成中（納期は 1 月末）",
      "- 2026-12-02 【状況】週次定例は火曜 10:00 から 30 分",
      "- 2026-11-30 【状況】見積は A 社・B 社・C 社の 3 社",
      "- 2026-11-28 【案件】来期の研修計画のたたき台を 12 月中に作る",
      "",
      "## 決定",
      "- 2026-11-28 【決定】議事録は当日中に共有する",
      "- 2026-11-21 【決定】経費精算の締めは毎月 25 日",
      "- 2026-11-14 【決定】共有フォルダーの命名は「年月日_件名」に揃える。古いファイルは 12 月中に順次リネームし、リネームが済んだものから旧フォルダーを削除する",
      "",
      "## メモ",
      "日付の無い古い形式の行：会議室の予約は前日までに",
    ].join("\n"),
    entries: [
      { line: 6, date: "2026-12-04", category: "案件", text: "提案書ドラフトを営業と作成中（納期は 1 月末）" },
      { line: 7, date: "2026-12-02", category: "状況", text: "週次定例は火曜 10:00 から 30 分" },
      { line: 8, date: "2026-11-30", category: "状況", text: "見積は A 社・B 社・C 社の 3 社" },
      { line: 9, date: "2026-11-28", category: "案件", text: "来期の研修計画のたたき台を 12 月中に作る" },
      { line: 12, date: "2026-11-28", category: "決定", text: "議事録は当日中に共有する" },
      { line: 13, date: "2026-11-21", category: "決定", text: "経費精算の締めは毎月 25 日" },
      {
        line: 14,
        date: "2026-11-14",
        category: "決定",
        text: "共有フォルダーの命名は「年月日_件名」に揃える。古いファイルは 12 月中に順次リネームし、リネームが済んだものから旧フォルダーを削除する",
      },
    ],
  },
  "inbox/2026-12-06_desk-01.md": {
    name: "inbox/2026-12-06_desk-01.md",
    hash: HASH,
    updated: new Date(2026, 11, 6, 10, 45).toISOString(),
    text: "- 2026-12-06 【決定】見積は B 社で内定。正式発注は 12/12 の定例で確定\n- 2026-12-06 【決定】提案書の納期表記は「1 月末」に統一\n",
    entries: [],
  },
};

export function memoryFile(name: string): MemoryFileResponse {
  const hit = MEMORY_FILES[name];
  if (hit) return hit;
  const short = name.replace(/^canonical\//, "").replace(/\.md$/, "");
  return {
    name,
    hash: HASH,
    updated: new Date(2026, 11, 3, 18, 0).toISOString(),
    text: `# ${short}\n\n## 基本\n- 2026-12-01 【方針】${short} の雛形（架空の記入例）\n- 2026-11-20 【文体】です・ます調で簡潔に\n- 2026-11-18 【場所】共有フォルダー：（会社のSharePoint）/sites/（チーム名）/共有ドキュメント\n`,
    entries: [
      { line: 4, date: "2026-12-01", category: "方針", text: `${short} の雛形（架空の記入例）` },
      { line: 5, date: "2026-11-20", category: "文体", text: "です・ます調で簡潔に" },
      { line: 6, date: "2026-11-18", category: "場所", text: "共有フォルダー：（会社のSharePoint）/sites/（チーム名）/共有ドキュメント" },
    ],
  };
}

export const INBOX: MemoryListResponse = {
  files: [
    { name: "inbox/2026-12-06_desk-01.md", updated: new Date(2026, 11, 6, 10, 45).toISOString(), lines: 2 },
    { name: "inbox/2026-12-05_desk-03.md", updated: new Date(2026, 11, 5, 17, 2).toISOString(), lines: 4 },
  ],
};

export const ARCHIVE: MemoryListResponse = {
  files: [
    { name: "archive/2026-12-04_desk-02.md", updated: new Date(2026, 11, 4, 12, 30).toISOString(), lines: 3 },
    { name: "archive/versions/CONTEXT_20261204-123000.md", updated: new Date(2026, 11, 4, 12, 30).toISOString(), lines: 22 },
  ],
};

export function overview(opts: { mode?: "local" | "sharepoint"; pending?: number; conflicts?: number; status?: MemoryOverview["sync"]["status"] } = {}): MemoryOverview {
  return {
    files: [
      { name: "canonical/RULES.md", hash: HASH, lines: 18, updated: "2026-12-03T09:00:00Z", dirty: false },
      { name: "canonical/CONTEXT.md", hash: HASH, lines: 17, updated: "2026-12-06T00:12:00Z", dirty: (opts.conflicts ?? 0) > 0 },
      { name: "canonical/INDEX.md", hash: HASH, lines: 31, updated: "2026-12-01T09:00:00Z", dirty: false },
      { name: "canonical/METHODS.md", hash: HASH, lines: 12, updated: "2026-11-27T09:00:00Z", dirty: false },
    ],
    inbox: 2,
    archive: 14,
    pending: opts.pending ?? 1,
    sync: {
      mode: opts.mode ?? "sharepoint",
      status: opts.status ?? "done",
      last: DEMO_NOW - 2 * 60_000,
      conflicts: opts.conflicts ?? 0,
    },
  };
}

export const CONFLICT: Conflict = {
  id: "cf-1",
  fileId: "canonical/CONTEXT.md",
  name: "canonical/CONTEXT.md",
  local: "",
  remote: "",
  etag: "\"7\"",
  expectedHash: HASH,
  diff: [
    { value: "## 進行中\n", added: false, removed: false, count: 1 },
    { value: "- 2026-12-05 【状況】週次定例は水曜 10:00 から 30 分に変更\n", added: true, removed: false, count: 1 },
    { value: "- 2026-12-02 【状況】週次定例は火曜 10:00 から 30 分\n", added: false, removed: true, count: 1 },
    { value: "- 2026-11-30 【状況】見積は A 社・B 社・C 社の 3 社\n", added: false, removed: false, count: 1 },
  ],
};

export const SETTINGS: Settings = {
  automation: true,
  accountKind: "work",
  account: "（職場アカウント）",
  copilotUrl: "https://m365.cloud.microsoft/chat",
  cdpPort: 9222,
  defaultConcurrency: 3,
  site: "",
  library: "Shared Documents",
  baseFolder: "",
};

export function health(state: HealthAuthenticated["cdp"]["state"] = "ready", automation = true): HealthAuthenticated {
  return {
    ok: true,
    version: "1.0.2",
    device: "desk-01",
    dataDir: String.raw`C:\Users\（ユーザー名）\AppData\Local\copilot-hub\data`,
    automation,
    cdp: { state, target: "copilot" },
    queue: 0,
    workers: { open: 0 },
  };
}
