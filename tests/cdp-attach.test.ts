import { test } from "node:test";
import assert from "node:assert/strict";
import { basename } from "node:path";
import { settingsSchema } from "@hub/contracts";
import type { NoteCode } from "@hub/contracts";
import { attachFilesWithRecovery } from "../apps/server/src/cdp/attach";
import { defaultSelectorsConfig } from "../apps/server/src/cdp/config";
import {
  domClearResidualAttachments,
  domClickAttachButton,
  domClickUploadMenu,
  domFindFileInput,
  domPerformanceNow,
  domReadAttachDiagnostic,
  domReadAttachOverflowCount,
  domReadAttachToolbarProbe,
  domReadAttachmentSnapshot,
  domTagUploadInput,
  domVerifyOrigin,
} from "../apps/server/src/cdp/dom";
import type { Clock, PageTransport } from "../apps/server/src/cdp/transport";

class VirtualClock implements Clock {
  time = 100_000;
  now(): number {
    return this.time;
  }
  async sleep(ms: number): Promise<void> {
    this.time += Math.max(0, ms);
    await Promise.resolve();
  }
}

interface FakeChip {
  name: string;
  live: string;
  busy: boolean;
}

interface FakeAttachOptions {
  /** DOM.setFileInputFiles (通常 nodeId) でチップを追加するか */
  acceptDirectInput?: boolean | ((file: string, callNo: number) => boolean);
  /** FileChooser 経由 (backendNodeId) でチップを追加するか */
  acceptChooser?: boolean;
  /** チップを最新 N 件だけ表示（/home の 3 件折りたたみ仕様再現） */
  maxVisibleChips?: number;
  /** チップ追加時の初期 live / busy 状態 */
  initialChipState?: (name: string, attempt: number) => { live: string; busy: boolean };
  /** 失敗トーストを出すか */
  failToast?: () => string[];
  /** +N オーバーフロー表記を隠すか */
  showOverflowBadge?: boolean;
  /** リロード回数ごとに状態をリセットして動作を変えるフック */
  onReload?: (reloadIndex: number) => void;
}

function createFakeAttachPage(
  clock: VirtualClock,
  opts: FakeAttachOptions = {},
): {
  page: PageTransport;
  chips: FakeChip[];
  stats: {
    directSets: number;
    chooserIntercepts: number;
    chooserSets: number;
    clears: number;
    tags: number;
  };
  resetChips: () => void;
} {
  const listeners = new Map<string, Set<(p: Record<string, unknown>) => void>>();
  let chips: FakeChip[] = [];
  let intercepting = false;
  let directCallNo = 0;
  let reloadCount = 0;
  const stats = {
    directSets: 0,
    chooserIntercepts: 0,
    chooserSets: 0,
    clears: 0,
    tags: 0,
  };

  const visibleChips = (): FakeChip[] => {
    const limit = opts.maxVisibleChips ?? 99;
    return chips.slice(-limit);
  };

  const addChip = (filePath: string) => {
    const name = basename(filePath);
    const st = opts.initialChipState?.(name, reloadCount) ?? {
      live: "アップロードが完了しました",
      busy: false,
    };
    chips.push({ name, live: st.live, busy: st.busy });
  };

  const page: PageTransport = {
    targetId: "fake-attach-target",
    async call<T>(fn: (...args: never[]) => T | Promise<T>, ...args: unknown[]): Promise<T> {
      if (fn === (domVerifyOrigin as unknown)) {
        return { ok: true, origin: "https://m365.cloud.microsoft" } as T;
      }
      if (fn === (domTagUploadInput as unknown)) {
        stats.tags++;
        return { editor: true, picked: 0, frame: 0, inputs: [] } as T;
      }
      if (fn === (domPerformanceNow as unknown)) {
        return clock.now() as T;
      }
      if (fn === (domReadAttachmentSnapshot as unknown)) {
        const vis = visibleChips();
        return {
          count: vis.length,
          items: vis.map((c) => ({
            name: c.name,
            names: [c.name],
            live: c.live,
            busy: c.busy,
          })),
          usedItemSelector: ".fai-BebopAttachment",
          usedListSelector: ".fai-AttachmentList",
          laxUsed: false,
          listHtml: "",
        } as T;
      }
      if (fn === (domReadAttachToolbarProbe as unknown)) {
        const vis = visibleChips();
        return { lists: 1, items: vis.length, busyUnnamed: 0 } as T;
      }
      if (fn === (domReadAttachOverflowCount as unknown)) {
        const hidden = Math.max(0, chips.length - visibleChips().length);
        const show = opts.showOverflowBadge ?? true;
        return {
          n: show ? hidden : 0,
          found: show && hidden > 0,
          label: show && hidden > 0 ? `+${hidden}` : "",
        } as T;
      }
      if (fn === (domReadAttachDiagnostic as unknown)) {
        return {
          toasts: opts.failToast?.() ?? [],
          uploads: 0,
          uploadsNamed: 0,
          chipCount: visibleChips().length,
          tempChat: false,
          vis: "visible",
        } as T;
      }
      if (fn === (domClearResidualAttachments as unknown)) {
        stats.clears++;
        chips = [];
        return { clicked: 1, items: 0 } as T;
      }
      if (fn === (domClickAttachButton as unknown)) {
        return { clicked: true, label: "コンテンツを追加", inComposer: true, n: 1 } as T;
      }
      if (fn === (domClickUploadMenu as unknown)) {
        if (intercepting && (opts.acceptChooser ?? true)) {
          const set = listeners.get("Page.fileChooserOpened");
          if (set) {
            for (const h of set) {
              h({ mode: "selectSingle", backendNodeId: 777 });
            }
          }
        }
        return { clicked: true, label: "このデバイスからアップロード", n: 1, newInputs: 0 } as T;
      }
      if (fn === (domFindFileInput as unknown)) {
        return null as T;
      }
      throw new Error(`Unexpected page.call: ${fn.name} (${JSON.stringify(args)})`);
    },
    async callObject(): Promise<string | undefined> {
      return undefined;
    },
    async command<T = Record<string, unknown>>(
      method: string,
      params: Record<string, unknown> = {},
    ): Promise<T> {
      if (method === "DOM.enable" || method === "Page.enable") return {} as T;
      if (method === "DOM.getDocument") return { root: { nodeId: 1 } } as T;
      if (method === "DOM.querySelector") return { nodeId: 42 } as T;
      if (method === "Page.setInterceptFileChooserDialog") {
        intercepting = Boolean(params.enabled);
        if (intercepting) stats.chooserIntercepts++;
        return {} as T;
      }
      if (method === "DOM.setFileInputFiles") {
        const files = (params.files as string[]) ?? [];
        if (typeof params.backendNodeId === "number") {
          stats.chooserSets++;
          if (opts.acceptChooser ?? true) {
            for (const f of files) addChip(f);
          }
        } else {
          directCallNo++;
          stats.directSets++;
          const allow =
            typeof opts.acceptDirectInput === "function"
              ? opts.acceptDirectInput(files[0] ?? "", directCallNo)
              : (opts.acceptDirectInput ?? true);
          if (allow) {
            for (const f of files) addChip(f);
          }
        }
        return {} as T;
      }
      if (method === "Input.dispatchKeyEvent") return {} as T;
      throw new Error(`Unexpected command: ${method}`);
    },
    onEvent(method, handler) {
      let set = listeners.get(method);
      if (!set) {
        set = new Set();
        listeners.set(method, set);
      }
      set.add(handler);
      return () => {
        set?.delete(handler);
      };
    },
    close() {},
  };

  return {
    page,
    get chips() {
      return chips;
    },
    stats,
    resetChips: () => {
      reloadCount++;
      chips = [];
      opts.onReload?.(reloadCount);
    },
  };
}

const settings = settingsSchema.parse({ account: "owner@example.invalid" });
const selectors = defaultSelectorsConfig();

test("添付：通常成功（1 ファイルずつタグ付け→setFileInputFiles→完了確認）", async () => {
  const clock = new VirtualClock();
  const fake = createFakeAttachPage(clock);
  const notes: NoteCode[] = [];
  let reloads = 0;

  await attachFilesWithRecovery(
    {
      page: fake.page,
      settings,
      selectors,
      clock,
      hooks: { note: (c) => notes.push(c), cancelled: () => false },
      onHardReset: async () => {
        reloads++;
        fake.resetChips();
      },
      fileSizeBytes: () => 1024,
    },
    [
      { name: "a.txt", path: "C:/staging/a.txt" },
      { name: "b.pdf", path: "C:/staging/b.pdf" },
    ],
  );

  assert.equal(fake.stats.tags, 2);
  assert.equal(fake.stats.directSets, 2);
  assert.equal(fake.stats.chooserIntercepts, 0);
  assert.equal(reloads, 0);
  assert.equal(notes.length, 0);
});

test("添付：8 秒チップ未出現で FileChooser 方式（＋→デバイスからアップロード）へ自動切替", async () => {
  const clock = new VirtualClock();
  const fake = createFakeAttachPage(clock, {
    acceptDirectInput: false,
    acceptChooser: true,
  });

  await attachFilesWithRecovery(
    {
      page: fake.page,
      settings,
      selectors,
      clock,
      hooks: { note: () => {}, cancelled: () => false },
      onHardReset: async () => {},
      fileSizeBytes: () => 2048,
    },
    [{ name: "fallback.txt", path: "C:/staging/fallback.txt" }],
  );

  assert.equal(fake.stats.directSets, 1);
  assert.equal(fake.stats.chooserIntercepts, 1);
  assert.equal(fake.stats.chooserSets, 1);
  assert.ok(clock.now() >= 100_000 + 8000);
});

test("添付：4 件以上（5 件）で最新 3 件しか表示されず +N 無しでも 1 件ずつ完了判定して即完了", async () => {
  const clock = new VirtualClock();
  const fake = createFakeAttachPage(clock, {
    maxVisibleChips: 3,
    showOverflowBadge: false,
  });

  const files = [1, 2, 3, 4, 5].map((n) => ({
    name: `file_0${n}.txt`,
    path: `C:/staging/file_0${n}.txt`,
  }));

  const start = clock.now();
  await attachFilesWithRecovery(
    {
      page: fake.page,
      settings,
      selectors,
      clock,
      hooks: { note: () => {}, cancelled: () => false },
      onHardReset: async () => {},
      fileSizeBytes: () => 1024,
    },
    files,
  );

  assert.equal(fake.stats.directSets, 5);
  assert.ok(clock.now() - start < 10_000, "should complete immediately without stalling");
});

test("添付：45 秒変化なしで再添付（attempt=2）へ早期切替して成功", async () => {
  const clock = new VirtualClock();
  let attempt2Reached = false;
  const fake = createFakeAttachPage(clock, {
    maxVisibleChips: 3,
    showOverflowBadge: false,
    // attempt 1 の 1 件目だけ busy のまま終わらない状態にして、4 件添付後に最終待ちで 45 秒 stall を誘発
    initialChipState: (name) => {
      if (!attempt2Reached && name === "f4.txt") {
        return { live: "アップロード中", busy: true };
      }
      return { live: "アップロードが完了しました", busy: false };
    },
  });

  const notes: NoteCode[] = [];
  const origClear = fake.page.call.bind(fake.page);
  fake.page.call = async <T>(fn: (...args: never[]) => T | Promise<T>, ...args: unknown[]) => {
    if (fn === (domClearResidualAttachments as unknown)) {
      attempt2Reached = true;
    }
    return origClear(fn, ...args);
  };

  await attachFilesWithRecovery(
    {
      page: fake.page,
      settings,
      selectors,
      clock,
      hooks: { note: (c) => notes.push(c), cancelled: () => false },
      onHardReset: async () => {
        fake.resetChips();
      },
      fileSizeBytes: () => 512 * 1024,
    },
    [1, 2, 3, 4].map((i) => ({ name: `f${i}.txt`, path: `C:/staging/f${i}.txt` })),
  );

  assert.ok(notes.includes("ATTACH_RETRIED"));
  assert.ok(fake.stats.clears >= 1);
});

test("添付：失敗トーストまたは全手段失敗で最大 2 回開き直し後に Fault('ATTACH_FAILED')", async () => {
  const clock = new VirtualClock();
  const fake = createFakeAttachPage(clock, {
    acceptDirectInput: false,
    acceptChooser: false,
  });

  const notes: NoteCode[] = [];
  let reloads = 0;

  await assert.rejects(
    attachFilesWithRecovery(
      {
        page: fake.page,
        settings,
        selectors,
        clock,
        hooks: { note: (c) => notes.push(c), cancelled: () => false },
        onHardReset: async () => {
          reloads++;
          fake.resetChips();
        },
        fileSizeBytes: () => 1024,
      },
      [{ name: "broken.pdf", path: "C:/staging/broken.pdf" }],
    ),
    { code: "ATTACH_FAILED" },
  );

  assert.equal(reloads, 2);
  assert.equal(notes.filter((n) => n === "ATTACH_RETRIED").length, 2);
});

test("添付：キャンセル検知で即座に Fault('CANCELLED')", async () => {
  const clock = new VirtualClock();
  const fake = createFakeAttachPage(clock);
  await assert.rejects(
    attachFilesWithRecovery(
      {
        page: fake.page,
        settings,
        selectors,
        clock,
        hooks: { note: () => {}, cancelled: () => true },
        onHardReset: async () => {},
        fileSizeBytes: () => 1024,
      },
      [{ name: "a.txt", path: "C:/staging/a.txt" }],
    ),
    { code: "CANCELLED" },
  );
});
