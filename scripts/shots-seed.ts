/**
 * 画面撮影の「実サーバーモード」用：一時データ領域に実物の Store・MemoryService・Engine・application() を組み、
 * 架空データをサーバーの実データ形で投入して、本番ビルドの Web（dist/app/web）を配信する。
 * エンジンの tick は止めたまま（start しない）なので、投入した状態がそのまま画面に出る。
 */
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { createServer, type AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { serve } from "@hono/node-server";
import {
  settingsSchema,
  type MemoryProposalItem,
  type ModelKey,
  type Msg,
  type NoteCode,
  type RunNote,
  type Settings,
  type TaskView,
  type TurnView,
} from "@hub/contracts";
import { Store, uid } from "../apps/server/src/db/store";
import { migrate } from "../apps/server/src/db/migrate";
import { MemoryService } from "../apps/server/src/memory/service";
import { SyncService } from "../apps/server/src/memory/sync";
import { memoryRoutes } from "../apps/server/src/api/memory";
import { Engine } from "../apps/server/src/engine/engine";
import type { StoredRun } from "../apps/server/src/engine/types";
import { application } from "../apps/server/src/api/app";
import type { CopilotDriver } from "../apps/server/src/ports";

const root = resolve(import.meta.dirname, "..");

export interface ShotRoute {
  /** URL のハッシュ部（#/t/<id> など） */
  hash: string;
  /** 撮影前に適用する設定（自動操作 OFF の手動フォールバックなど） */
  settings?: Partial<Settings>;
  /** 読み込み後にページで実行する操作（ドロワーを開く等。固定の式のみ） */
  action?: string;
  /** 撮影直前に評価して report に残す確認（文字列を返す式） */
  check?: string;
}

export interface RealServer {
  base: string;
  token: string;
  routes: Record<string, ShotRoute>;
  setSettings(patch: Partial<Settings>): void;
  close(): Promise<void>;
}

const MIN = 60_000;

function canonical(title: string, purpose: string, sections: [string, string[]][]): string {
  const body = sections.map(([h, lines]) => `## ${h}\n\n${lines.join("\n")}`).join("\n\n");
  return `# ${title}\n\n${purpose}\n\n${body}\n`;
}

const RULES = canonical("RULES", "決め事・文体を 1 行 1 事実で記録する。", [
  [
    "文体",
    [
      "- 2026-11-02 【文体】結論を先に 1 文で書き、根拠は箇条書きで 3 点までにする",
      "- 2026-11-02 【文体】社外向けの文面は「です・ます」で統一する",
      "- 2026-11-09 【文体】数値には単位と基準日を必ず添える",
      "- 2026-11-16 【文体】略語は初出で正式名称を併記する",
      "- 2026-11-30 【文体】表は 5 列以内、列名は 6 文字以内に収める",
    ],
  ],
  [
    "決め事",
    [
      "- 2026-10-28 【決め事】見積の比較は税抜・年額で揃えてから並べる",
      "- 2026-11-04 【決め事】議事録の決定事項には担当と期限を必ず付ける",
      "- 2026-11-12 【決め事】社外に出す資料は前日 17 時までに上長確認に回す",
      "- 2026-11-20 【決め事】会議の招集は 3 営業日前までに出す",
      "- 2026-11-27 【決め事】共有フォルダーのファイル名は日付_件名_版 にする",
      "- 2026-12-01 【決め事】未確定の数字には「暫定」と明記する",
      "- 2026-12-03 【決め事】レビュー依頼には観点を 3 つ添える",
      "- 2026-12-04 【決め事】月次報告は第 2 営業日の午前中に提出する",
    ],
  ],
]);

const CONTEXT = canonical("CONTEXT", "いまの状況・進行中の案件・決定を 1 行 1 事実で記録する。", [
  [
    "進行中",
    [
      "- 2026-12-04 【案件】提案書ドラフトを営業企画と作成中（納期は 1 月末）",
      "- 2026-12-02 【状況】週次定例は火曜 10:00 から 30 分",
      "- 2026-11-28 【案件】勤怠ツールの乗り換えを比較中（候補 3 社）",
      "- 2026-11-25 【状況】来期の研修計画はたたき台の段階",
      "- 2026-11-21 【決定】経費精算の締めは毎月 25 日",
      "- 2026-11-18 【案件】社内 FAQ の言い回し統一を進行中",
      "- 2026-11-14 【状況】問い合わせ窓口の一次回答は当番制",
    ],
  ],
  [
    "決定",
    [
      "- 2026-11-10 【決定】見積依頼は A 社・B 社・C 社の 3 社に絞る",
      "- 2026-11-07 【決定】議事録は会議翌日の正午までに共有する",
      "- 2026-11-05 【決定】提案書の表紙は新しいテンプレートを使う",
      "- 2026-11-01 【決定】資料の保存先はチームの共有ライブラリに一本化",
      "- 2026-10-30 【決定】週報は箇条書き 5 行以内",
      "メモ：この行は形式外（日付なし）の例。保持されて通常行として表示される",
    ],
  ],
]);

const INDEX = canonical("INDEX", "場所・URL・ツール・連絡先を 1 行 1 事実で記録する。", [
  [
    "場所",
    [
      "- 2026-11-01 【場所】提案書の原本は 共有ライブラリ/営業企画/提案書",
      "- 2026-11-03 【場所】議事録は 共有ライブラリ/定例/議事録 に日付順",
      "- 2026-11-08 【場所】見積書は 共有ライブラリ/調達/見積 に会社別",
      "- 2026-11-15 【場所】研修資料は 共有ライブラリ/人材育成/研修",
      "- 2026-11-22 【場所】テンプレートは 共有ライブラリ/共通/テンプレート",
    ],
  ],
  [
    "ツール",
    [
      "- 2026-11-02 【ツール】議事録の下書きは文字起こしツールで作る",
      "- 2026-11-09 【ツール】タスク管理はチームのプランナーを使う",
      "- 2026-11-16 【ツール】日程調整はスケジュールアシスタントを使う",
      "- 2026-11-23 【ツール】図表は表計算から貼り付ける",
      "- 2026-11-30 【ツール】翻訳は社内の翻訳ツールを使う",
      "- 2026-12-02 【連絡先】調達の窓口は調達チームの共有アドレス",
      "- 2026-12-05 【連絡先】研修の相談は人材育成チームの当番",
    ],
  ],
]);

const METHODS = canonical("METHODS", "繰り返し使える実務の手順を 1 行 1 事実で記録する。", [
  [
    "議事録",
    [
      "- 2026-11-04 【手順】文字起こし → 決定事項 → ToDo（担当・期限）→ 保留 の順にまとめる",
      "- 2026-11-11 【手順】決定事項は主語と期限が無いものを差し戻す",
      "- 2026-11-18 【手順】ToDo は担当者ごとに並べ替えて共有する",
    ],
  ],
  [
    "比較・レビュー",
    [
      "- 2026-11-06 【手順】見積比較は 初期費用・月額・年額・契約期間 の 4 列で並べる",
      "- 2026-11-13 【手順】提案書との突合は 金額・納期・範囲 の 3 点を確認する",
      "- 2026-11-20 【手順】レビューは事実・数字・表現の順に見る",
      "- 2026-11-27 【手順】差分は旧版を残してから反映する",
      "- 2026-12-01 【手順】比較表の末尾に推奨と理由を 1 行で書く",
      "- 2026-12-03 【手順】最終確認は印刷イメージで行う",
      "- 2026-12-05 【手順】送付前に宛先・添付・件名の 3 点を読み上げ確認する",
    ],
  ],
]);

async function freePort(): Promise<number> {
  return new Promise((ok, ng) => {
    const s = createServer();
    s.once("error", ng);
    s.listen(0, "127.0.0.1", () => {
      const port = (s.address() as AddressInfo).port;
      s.close(() => ok(port));
    });
  });
}

/** 架空データを投入した実サーバーを起動する */
export async function startRealServer(): Promise<RealServer> {
  const dir = mkdtempSync(join(tmpdir(), "hub-shots-data-"));
  const memDir = join(dir, "memory", "canonical");
  mkdirSync(memDir, { recursive: true });
  for (const [name, text] of Object.entries({ "RULES.md": RULES, "CONTEXT.md": CONTEXT, "INDEX.md": INDEX, "METHODS.md": METHODS })) {
    writeFileSync(join(memDir, name), text, "utf8");
  }

  const db = new Store(join(dir, "hub.sqlite"));
  migrate(db);
  db.put("meta", { id: "device", name: "desk-01" });
  const setSettings = (patch: Partial<Settings>) => {
    const cur = settingsSchema.parse(db.get<{ value: unknown }>("settings", "user")?.value ?? {});
    db.put("settings", { id: "user", value: settingsSchema.parse({ ...cur, ...patch }) });
  };
  setSettings({ automation: true, account: "（職場アカウント）", defaultConcurrency: 3 });
  const getSettings = () => settingsSchema.parse(db.get<{ value: unknown }>("settings", "user")?.value ?? {});

  const driver: CopilotDriver = {
    status: () => Promise.resolve({ state: "ready", target: "copilot", openWorkers: 0 }),
    open: () => Promise.reject(new Error("撮影モードではドライバーを使いません")),
    exhausted: () => [],
    closeAllWorkers: () => Promise.resolve(0),
  };
  const memory = new MemoryService(db, join(dir, "memory"), join(root, "config"));
  const sync = new SyncService(db, memory, getSettings);
  // 先にエンジンを作る（起動時リカバリが投入データを書き換えないように）。tick は開始しない
  const engine = new Engine({ db, driver, memory, configDir: join(root, "config"), stagingDir: join(dir, "staging"), settings: getSettings });

  const now = Date.now();
  const at = (minAgo: number, sec = 0) => now - minAgo * MIN + sec * 1000;

  const thread = (id: string, title: string, created: number) => db.put("thread", { id, title, created });
  const message = (runId: string, threadId: string, label: string, text: string, role: Msg["role"] = "assistant", createdAt = now) =>
    db.put<Msg>("message", { id: `${runId}/${label}`, threadId, runId, role, label, text, revision: 1, createdAt });
  const note = (code: NoteCode, text: string, t: number): RunNote => ({ code, text, at: t });
  const turn = (turnId: string, kind: TurnView["kind"], status: TurnView["status"], extra: Partial<TurnView> = {}): TurnView => ({
    turnId,
    kind,
    round: 1,
    status,
    step: status === "done" ? "collect" : null,
    model: "auto",
    modelUsed: status === "done" ? "auto" : null,
    attempt: status === "waiting" ? 0 : 1,
    startedAt: null,
    finishedAt: null,
    progress: "",
    reason: "",
    notes: [],
    ...extra,
  });
  const task = (id: string, title: string, model: ModelKey, status: TaskView["status"], extra: Partial<TaskView> = {}): TaskView => ({
    id,
    worker: `W${id.slice(1)}`,
    title,
    model,
    modelUsed: status === "done" ? model : null,
    status,
    step: status === "done" ? "collect" : null,
    attempt: status === "waiting" ? 0 : 1,
    startedAt: null,
    finishedAt: null,
    progress: "",
    notes: [],
    attachments: [],
    dependsOn: [],
    reason: "",
    round: 1,
    ...extra,
  });
  const run = (id: string, threadId: string, text: string, extra: Partial<StoredRun>): StoredRun => {
    const tasks = extra.tasks ?? [];
    const r: StoredRun = {
      id,
      threadId,
      clientRequestId: `shot-${id}`,
      text,
      status: "done",
      phase: "done",
      mode: "delegate",
      round: 1,
      version: 10,
      concurrency: 3,
      modelPreference: "assign",
      planRepaired: false,
      degraded: null,
      reason: "",
      attachments: [],
      attachmentSizes: [],
      attachmentIds: [],
      turns: [],
      tasks,
      notes: [],
      memory: [],
      createdAt: now,
      startedAt: now,
      finishedAt: now,
      orchestratorConversation: "",
      orchestratorTurnCount: 1,
      effectiveConcurrency: 3,
      cancelRequested: false,
      turnsInternal: {},
      ...extra,
    };
    for (const t of r.turns) r.turnsInternal[t.turnId] = { prompt: `（撮影用のプロンプト：${t.turnId}）`, attachments: [], output: "" };
    db.put("run", r);
    message(id, threadId, "user", text, "user", r.createdAt);
    return r;
  };
  const memRefs = [
    { name: "canonical/RULES.md", hash: "", lines: 13, total: 13, truncated: false },
    { name: "canonical/CONTEXT.md", hash: "", lines: 6, total: 13, truncated: false },
  ];

  // ---------- 1. 完了（過去 run＋最新 delegate＋承認待ちの記憶提案）
  const TH_DONE = "th-weekly";
  thread(TH_DONE, "週次定例のまとめと、提案書ドラフトとの食い違いの確認（12/5 開催分・見積比較を含む）", at(95));
  run("r-past", TH_DONE, "先週の定例の文字起こしから、決定事項だけ抜き出して。", {
    createdAt: at(95),
    startedAt: at(95, 5),
    finishedAt: at(93),
    attachments: ["定例MTG_文字起こし_2026-11-28.txt"],
    attachmentSizes: [39_812],
    turns: [turn("plan", "plan", "done"), turn("integrate-1", "integrate", "done")],
    tasks: [
      task("T1", "決定事項の抽出", "opus", "done", { startedAt: at(94, 30), finishedAt: at(93, 40), attachments: ["定例MTG_文字起こし_2026-11-28.txt"] }),
      task("T2", "ToDo の抽出", "sonnet", "done", { startedAt: at(94, 30), finishedAt: at(93, 50) }),
    ],
  });
  message("r-past", TH_DONE, "final", "先週の定例の決定事項は **2 件** です。\n\n- 見積の依頼先を A 社・B 社・C 社の 3 社に絞る [W1]\n- 次回までに各社の納期を確認する [W2]", "assistant", at(93));

  const FILES = ["定例MTG_文字起こし_2026-12-05_第48回_営業企画部定例.txt", "見積比較.xlsx", "提案書_ドラフト_v3.pdf"];
  run("r-done", TH_DONE, "添付の定例の文字起こしと見積比較から、決定事項と ToDo をまとめて。提案書ドラフトと食い違いがないかも見て、問題があれば指摘して。", {
    createdAt: at(12),
    startedAt: at(12, 3),
    finishedAt: at(9, 15),
    attachments: FILES,
    attachmentSizes: [48_213, 31_744, 1_284_096],
    memory: memRefs,
    turns: [turn("plan", "plan", "done", { startedAt: at(12, 3), finishedAt: at(11, 40) }), turn("integrate-1", "integrate", "done", { startedAt: at(9, 50), finishedAt: at(9, 15) })],
    tasks: [
      task("T1", "決定事項・ToDo の抽出", "opus", "done", { attachments: [FILES[0]], startedAt: at(11, 35), finishedAt: at(10, 23) }),
      task("T2", "見積 3 社の比較整理", "sonnet", "done", { attachments: [FILES[1]], startedAt: at(11, 35), finishedAt: at(10, 4) }),
      task("T3", "提案書ドラフトとの食い違い確認", "gpt", "done", {
        modelUsed: "auto",
        attachments: [FILES[2], FILES[0]],
        startedAt: at(11, 35),
        finishedAt: at(9, 31),
        notes: [note("MODEL_FALLBACK", "gpt の上限バナーを検知して auto に切り替えて再送しました", at(10, 40))],
      }),
      task("T4", "統合前レビュー（T1〜T3 の突合）", "auto", "done", { modelUsed: "auto", dependsOn: ["T1", "T2", "T3"], startedAt: at(9, 30), finishedAt: at(8, 52) }),
    ],
  });
  message("r-done", TH_DONE, "plan", "4 つに分けて進めます。T4 で T1〜T3 を突き合わせます。");
  for (const id of ["T1", "T2", "T3", "T4"]) message("r-done", TH_DONE, id, `${id} の作業結果（撮影用）`);
  message(
    "r-done",
    TH_DONE,
    "final",
    [
      "決定事項 3 件と ToDo 3 件をまとめました。提案書ドラフトに、確認が必要な食い違いが **1 点** あります。",
      "",
      "### 決定事項",
      "",
      "- 見積は B 社で内定 [W1][W2]",
      "- 正式発注は 12/12 の定例で確定 [W1]",
      "- 提案書の納期表記を「1 月末」に統一 [W1][W3]",
      "",
      "### ToDo",
      "",
      "| 担当 | 内容 | 期限 | 根拠 |",
      "|---|---|---|---|",
      "| 営業 | 提案書の金額を B 社の最新額に修正 | 12/9 | [W2][W3] |",
      "| 購買 | B 社へ発注準備の連絡 | 12/10 | [W1] |",
      "| 自分 | 12/12 の定例議題に正式発注を追加 | 12/11 | [W1] |",
      "",
      "### 確認が必要な点",
      "",
      "- **要確認** 提案書ドラフトの金額が、見積比較の B 社最新額と一致していません。[W2][W3]",
      "",
      "W4 のレビューで、T1〜T3 の結果に矛盾がないことを確認しています。[W4]",
    ].join("\n"),
    "assistant",
    at(9, 15),
  );
  const items: MemoryProposalItem[] = [
    { target: "CONTEXT.md", category: "決定", op: "add", line: "見積は B 社で内定。正式発注は 12/12 の定例で確定", reason: "今回の定例で確定したため" },
    { target: "CONTEXT.md", category: "決定", op: "add", line: "提案書の納期表記は「1 月末」に統一", reason: "W1 と W3 の両方で確認できたため" },
  ];
  memory.registerProposals({ id: "r-done", threadId: TH_DONE }, items);

  // ---------- 2. 実行中（モデル切替・再送・待機）
  const TH_RUN = "th-research";
  thread(TH_RUN, "新しい勤怠ツールの比較（3 社・料金と運用負荷）", at(30));
  run("r-run", TH_RUN, "勤怠ツール 3 社を、料金・打刻方法・運用負荷で比較して。最後に推奨を 1 つ。", {
    status: "running",
    phase: "workers",
    finishedAt: null,
    createdAt: at(3),
    startedAt: at(3, 2),
    memory: memRefs,
    turns: [
      turn("plan", "plan", "done", { startedAt: at(3, 2), finishedAt: at(2, 40) }),
      turn("T1", "worker", "done"),
      turn("T2", "worker", "running"),
      turn("T3", "worker", "retrying"),
      turn("T4", "worker", "waiting"),
    ],
    tasks: [
      task("T1", "A 社の料金と打刻方法", "opus", "done", { startedAt: at(2, 35), finishedAt: at(1, 20) }),
      task("T2", "B 社の料金と打刻方法", "gpt", "running", {
        modelUsed: "auto",
        step: "generate",
        progress: "推論 42 秒",
        startedAt: at(2, 35),
        notes: [note("MODEL_FALLBACK", "gpt の上限バナーを検知して auto に切り替えて再送しました", at(1, 50))],
      }),
      task("T3", "C 社の料金と打刻方法", "sonnet", "retrying", {
        modelUsed: "sonnet",
        step: "send",
        attempt: 2,
        startedAt: at(2, 35),
        notes: [note("RESENT_NO_RESPONSE", "応答が始まらないため新しいチャットで再送しました", at(0, 20))],
      }),
      task("T4", "運用負荷の比較と推奨", "auto", "waiting", { dependsOn: ["T1", "T2", "T3"] }),
    ],
  });
  message("r-run", TH_RUN, "plan", "3 社を並列で調べ、T4 で比較して推奨をまとめます。");
  message("r-run", TH_RUN, "T1", "A 社：月額 300 円/人、IC カードとスマートフォンで打刻。");

  // ---------- 3. direct
  const TH_DIRECT = "th-direct";
  thread(TH_DIRECT, "経費精算の締め日を確認", at(50));
  run("r-direct", TH_DIRECT, "経費精算の締め日はいつだっけ？", {
    mode: "direct",
    concurrency: 3,
    createdAt: at(50),
    startedAt: at(50, 2),
    finishedAt: at(49, 20),
    memory: memRefs,
    turns: [turn("plan", "plan", "done", { startedAt: at(50, 2), finishedAt: at(49, 20) })],
  });
  message("r-direct", TH_DIRECT, "final", "経費精算の締めは **毎月 25 日** です（11/21 の決定）。25 日が休日の場合は、直前の営業日が締めになります。", "assistant", at(49, 20));

  // ---------- 4. 手動フォールバック（自動操作 OFF：ワーカー 2 体が手動待ち）
  const TH_MANUAL = "th-plan";
  thread(TH_MANUAL, "来期の研修計画のたたき台", at(70));
  run("r-manual", TH_MANUAL, "来期の研修計画のたたき台を、新任向けと中堅向けに分けて作って。", {
    status: "waiting_user",
    phase: "workers",
    reason: "MANUAL",
    finishedAt: null,
    createdAt: at(6),
    startedAt: at(6, 2),
    turns: [turn("plan", "plan", "done"), turn("T1", "worker", "waiting_user", { reason: "MANUAL" }), turn("T2", "worker", "waiting_user", { reason: "MANUAL" })],
    tasks: [
      task("T1", "新任向けの研修案", "auto", "waiting_user", { reason: "MANUAL", attachments: [] }),
      task("T2", "中堅向けの研修案", "auto", "waiting_user", { reason: "MANUAL" }),
    ],
  });
  message("r-manual", TH_MANUAL, "plan", "新任向けと中堅向けに分けて案を作ります。");

  // ---------- 5. 添付失敗の要対応
  const TH_ATTACH = "th-minutes";
  thread(TH_ATTACH, "11 月の振り返り会の議事録", at(140));
  run("r-attach", TH_ATTACH, "振り返り会の録音メモと資料から議事録を作って。", {
    status: "waiting_user",
    phase: "workers",
    reason: "ATTACH_FAILED",
    finishedAt: null,
    createdAt: at(4),
    startedAt: at(4, 2),
    attachments: ["振り返り会_メモ.txt", "振り返り会_資料.pptx"],
    attachmentSizes: [12_288, 2_457_600],
    turns: [turn("plan", "plan", "done"), turn("T1", "worker", "done"), turn("T2", "worker", "waiting_user", { reason: "ATTACH_FAILED" })],
    tasks: [
      task("T1", "メモから決定事項を抽出", "opus", "done", { attachments: ["振り返り会_メモ.txt"], startedAt: at(3, 40), finishedAt: at(2, 50) }),
      task("T2", "資料の要点を整理", "sonnet", "waiting_user", {
        reason: "ATTACH_FAILED",
        step: "attach",
        attempt: 1,
        attachments: ["振り返り会_資料.pptx"],
        startedAt: at(3, 40),
        notes: [note("ATTACH_RETRIED", "添付チップが出ないためファイル選択方式でやり直しました", at(3, 20))],
      }),
    ],
  });
  message("r-attach", TH_ATTACH, "plan", "メモと資料を分けて整理します。");

  // ---------- その他のスレッド（一覧の長さ用）
  thread("th-faq", "社内 FAQ の言い回しを揃える", at(60 * 24 * 4));

  // ---------- 長期記憶：inbox と archive に 1 件ずつ（実データの経路で作る）
  const extra = memory.registerProposals({ id: "r-direct", threadId: TH_DIRECT }, [
    { target: "INDEX.md", category: "場所", op: "add", line: "経費精算の規程は 共有ライブラリ/総務/規程 にある", reason: "回答の根拠として参照したため" },
  ]);
  const rejected = memory.registerProposals({ id: "r-past", threadId: TH_DONE }, [
    { target: "METHODS.md", category: "手順", op: "add", line: "決定事項は 3 件ずつに区切って共有する", reason: "読みやすさのため" },
  ]);
  for (const p of rejected) memory.decideProposal(p.id, { decision: "reject", expectedHash: p.expectedHash });
  void extra;
  void uid;

  const port = await freePort();
  const origin = `http://127.0.0.1:${port}`;
  const token = `shots-${uid()}`;
  const app = application({
    engine,
    db,
    webDir: join(root, "dist", "app", "web"),
    dataDir: String.raw`C:\Users\（ユーザー名）\AppData\Local\copilot-hub\data`,
    origin,
    launchToken: token,
    memoryRouter: memoryRoutes({ db, memory, sync, settings: getSettings }),
    connectCdp: () => driver.status(),
  });
  const server = serve({ fetch: app.fetch, hostname: "127.0.0.1", port });
  await new Promise<void>((ok) => (server.listening ? ok() : server.once("listening", () => ok())));

  const routes: Record<string, ShotRoute> = {
    done: { hash: `#/t/${TH_DONE}` },
    running: { hash: `#/t/${TH_RUN}` },
    direct: { hash: `#/t/${TH_DIRECT}` },
    manual: { hash: `#/t/${TH_MANUAL}`, settings: { automation: false } },
    "attention-attach": { hash: `#/t/${TH_ATTACH}` },
    empty: { hash: "#/" },
    memory: { hash: "#/memory" },
    settings: { hash: "#/settings" },
    // ドロワー：開いたら先頭要素へフォーカス、背面は inert
    drawer: {
      hash: `#/t/${TH_DONE}`,
      action: `document.querySelector(".ctx .menu").click()`,
      check: `JSON.stringify({ focus: document.activeElement?.getAttribute("aria-label") ?? document.activeElement?.className ?? "", mainInert: document.querySelector("main.main")?.inert === true })`,
    },
    // スレッド削除：項目の削除ボタン → その場で確認
    "thread-delete": {
      hash: `#/t/${TH_DONE}`,
      action: `document.querySelector('.tdel[aria-label*="経費精算"]').click()`,
      check: `JSON.stringify({ confirm: document.querySelector(".tconfirm-q")?.textContent ?? "", focus: document.activeElement?.textContent ?? "" })`,
    },
  };

  return {
    base: origin,
    token,
    routes,
    setSettings,
    close: async () => {
      await new Promise<void>((ok) => {
        server.close(() => ok());
        (server as unknown as { closeAllConnections?: () => void }).closeAllConnections?.();
      });
      db.db.close();
      rmSync(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
    },
  };
}
