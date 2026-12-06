import { test } from "node:test";
import assert from "node:assert/strict";
import { resolve } from "node:path";
import { tmpdir } from "node:os";
import { settingsSchema } from "@hub/contracts";
import {
  CDP,
  ownsProfile,
  profileDir,
  registerManagedTarget,
  unregisterManagedTarget,
  type Target,
} from "../apps/server/src/cdp/client";
import { buildEdgeLaunchArgs } from "../apps/server/src/cdp/edge";
import { layoutWindows, type WorkArea, type WindowBounds } from "../apps/server/src/cdp/layout";
import {
  assertPromptText,
  attachmentNameMatch,
  compactText,
  findPromptResumePoint,
  isInitialNoResponse,
} from "../apps/server/src/cdp/text";

function overlaps(a: WindowBounds, b: WindowBounds): boolean {
  return (
    a.left < b.left + b.width &&
    b.left < a.left + a.width &&
    a.top < b.top + b.height &&
    b.top < a.top + a.height
  );
}

function insideWorkArea(w: WindowBounds, area: WorkArea): boolean {
  return (
    w.width >= 1 &&
    w.height >= 1 &&
    w.left >= area.left &&
    w.top >= area.top &&
    w.left + w.width <= area.left + area.width &&
    w.top + w.height <= area.top + area.height
  );
}

test("layoutWindows: 2〜4 枚で作業領域内かつ互いに非重複（通常画面・マルチモニタ原点・小さい画面）", () => {
  const areas: WorkArea[] = [
    { left: 0, top: 0, width: 1920, height: 1040 },
    { left: 100, top: 48, width: 1366, height: 720 },
    { left: 0, top: 0, width: 640, height: 480 },
    { left: 0, top: 0, width: 320, height: 240 },
    { left: 0, top: 0, width: 720, height: 1280 },
  ];

  for (const area of areas) {
    for (const count of [1, 2, 3, 4]) {
      const tiles = layoutWindows(count, area);
      assert.equal(tiles.length, count);
      for (const tile of tiles) {
        assert.ok(
          insideWorkArea(tile, area),
          `tile ${JSON.stringify(tile)} out of ${JSON.stringify(area)}`,
        );
      }
      for (let i = 0; i < tiles.length; i++) {
        for (let j = i + 1; j < tiles.length; j++) {
          assert.equal(
            overlaps(tiles[i], tiles[j]),
            false,
            `tiles ${i} and ${j} overlap in ${JSON.stringify(area)}`,
          );
        }
      }
    }
  }
  assert.deepEqual(layoutWindows(0, { left: 0, top: 0, width: 1280, height: 720 }), []);
});

test("Lexical 入力検証：短文『続けて』の改行増を許容し、不一致は INPUT_MISMATCH を送出", () => {
  // Lexical は空でも改行を入れるため、3文字の「続けて」が 5 文字になっても通る（Max(16, ceil(3*0.1))=16）
  assert.doesNotThrow(() => assertPromptText("続けて", "\n続けて\n"));
  assert.doesNotThrow(() => assertPromptText("続けて", "  続けて\u200B\r\n"));

  // 本文不一致（欠落・文字違い）は INPUT_MISMATCH
  assert.throws(() => assertPromptText("続けて", "続け"), /INPUT_MISMATCH/);
  assert.throws(() => assertPromptText("要約してください", "要約して"), /INPUT_MISMATCH/);

  // 長さ許容超過（空白が多すぎる等）も INPUT_MISMATCH
  assert.throws(() => assertPromptText("abc", "abc" + " ".repeat(20)), /INPUT_MISMATCH/);

  // compactText と resumePoint
  assert.equal(compactText("a \u200b\ufeff\r\nb\tc"), "abc");
  const rp = findPromptResumePoint("1行目\n2行目\n3行目", "1行目\n");
  assert.equal(rp.ok, true);
  assert.equal(rp.pos, "1行目\n".length);

  const bad = findPromptResumePoint("abcdef", "abX");
  assert.equal(bad.ok, false);
  assert.equal(bad.matched, 2);
});

test("添付名照合と初動無応答判定の純関数", () => {
  assert.equal(attachmentNameMatch("doc_01.txt", "doc_01.txt"), true);
  assert.equal(attachmentNameMatch("DOC_01.TXT…", "doc_01.txt"), true);
  assert.equal(attachmentNameMatch("part1of10.txt", "part10of10.txt"), false);

  // 初動無応答は generating=false かつ panels=0 かつ activityLen=0 かつ新返事なしのみ true
  assert.equal(isInitialNoResponse(false, { panels: 0, activityLen: 0 }, false, 0), true);
  assert.equal(isInitialNoResponse(true, { panels: 0, activityLen: 0 }, false, 0), false);
  assert.equal(isInitialNoResponse(false, { panels: 1, activityLen: 0 }, false, 0), false);
  assert.equal(isInitialNoResponse(false, { panels: 0, activityLen: 20 }, false, 0), false);
  assert.equal(isInitialNoResponse(false, { panels: 0, activityLen: 0 }, true, 5), false);
});

test("専用プロファイル照合・タブ一致・ハブ管理ターゲット除外・CDP 起動エラー識別", async (t) => {
  const flags = [
    "--user-data-dir=profile",
    "--remote-debugging-port=9222",
    "--remote-debugging-address=127.0.0.1",
  ];
  assert.ok(ownsProfile(flags, "profile", 9222));
  assert.ok(!ownsProfile(flags, "personal", 9222));
  assert.ok(!ownsProfile(flags, "profile", 9223));
  assert.ok(!ownsProfile([...flags, "--user-data-dir=other"], "profile", 9222));

  const s = settingsSchema.parse({ account: "owner@example.invalid" });
  const list: Target[] = [
    { id: "t-main", url: "https://m365.cloud.microsoft/chat", type: "page", webSocketDebuggerUrl: "ws://127.0.0.1:9222/devtools/page/main" },
    { id: "t-worker", url: "https://m365.cloud.microsoft/chat/conversation/1", type: "page", webSocketDebuggerUrl: "ws://127.0.0.1:9222/devtools/page/w1" },
    { id: "t-other", url: "https://m365.cloud.microsoft/chatother", type: "page", webSocketDebuggerUrl: "ws://127.0.0.1:9222/devtools/page/o" },
  ];
  assert.equal(CDP.matches(list, s.copilotUrl).length, 2);

  // 管理外 2 枚は DUPLICATE_TABS
  const targetsMock = t.mock.method(CDP, "targets", async () => list);
  await assert.rejects(CDP.connect(s, s.copilotUrl), /DUPLICATE_TABS/);

  // ワーカーターゲットを管理下登録すると matchesCopilot(excludeManaged:true) から除外される
  registerManagedTarget("t-worker");
  try {
    const unmanaged = CDP.matchesCopilot(list, s.copilotUrl, { excludeManaged: true });
    assert.equal(unmanaged.length, 1);
    assert.equal(unmanaged[0].id, "t-main");
  } finally {
    unregisterManagedTarget("t-worker");
  }

  // SharePoint URL は常に厳密 1 枚制約を維持
  const spList: Target[] = [
    { id: "sp1", url: "https://example.invalid/sites/team", type: "page", webSocketDebuggerUrl: "ws://127.0.0.1:9222/devtools/page/sp1" },
    { id: "sp2", url: "https://example.invalid/sites/team/SitePages/Home.aspx", type: "page", webSocketDebuggerUrl: "ws://127.0.0.1:9222/devtools/page/sp2" },
  ];
  targetsMock.mock.mockImplementation(async () => spList);
  await assert.rejects(CDP.connect(s, "https://example.invalid/sites/team"), /DUPLICATE_TABS/);
});

test("CDP 接続失敗は ECONNREFUSED(CDP_OFFLINE) とプロファイル不正(CDP_PROFILE_MISMATCH)を区別", async (t) => {
  const settings = settingsSchema.parse({});
  const refused = Object.assign(new Error("refused"), { code: "ECONNREFUSED" });
  const fetchMock = t.mock.method(globalThis, "fetch", async () => {
    throw new TypeError("fetch failed", { cause: refused });
  });
  await assert.rejects(CDP.targets(settings), {
    message: "CDP_OFFLINE",
    status: 503,
    cause: refused,
  });
  fetchMock.mock.mockImplementation(async () => new Response("{}"));
  await assert.rejects(CDP.targets(settings), { message: "CDP_PROFILE_MISMATCH" });
});

test("環境変数 COPILOT_HUB_EDGE_PROFILE_DIR の上書き・ownsProfile 一貫性・拡張無効化オプトイン", () => {
  const prevOverride = process.env.COPILOT_HUB_EDGE_PROFILE_DIR;
  const prevDisable = process.env.COPILOT_HUB_EDGE_DISABLE_EXTENSIONS;
  try {
    delete process.env.COPILOT_HUB_EDGE_PROFILE_DIR;
    const defaultDir = profileDir();
    assert.ok(defaultDir.endsWith("edge-profile"));

    // 相対パスや空文字は無視して既定値を使う
    process.env.COPILOT_HUB_EDGE_PROFILE_DIR = "relative/profile";
    assert.equal(profileDir(), defaultDir);
    process.env.COPILOT_HUB_EDGE_PROFILE_DIR = "   ";
    assert.equal(profileDir(), defaultDir);

    // 絶対パスなら上書きされ、buildEdgeLaunchArgs と ownsProfile で一貫する
    const custom = resolve(tmpdir(), "copilot-hub-test-profile");
    process.env.COPILOT_HUB_EDGE_PROFILE_DIR = custom;
    assert.equal(profileDir(), custom);

    const s = settingsSchema.parse({ cdpPort: 9225 });
    const argsDefault = buildEdgeLaunchArgs(s, ["https://m365.cloud.microsoft/chat"], {});
    assert.ok(ownsProfile(argsDefault, profileDir(), 9225));
    assert.equal(argsDefault.includes("--disable-extensions"), false);

    const argsNoExt = buildEdgeLaunchArgs(s, ["https://m365.cloud.microsoft/chat"], {
      COPILOT_HUB_EDGE_DISABLE_EXTENSIONS: "1",
    });
    assert.ok(ownsProfile(argsNoExt, profileDir(), 9225));
    assert.equal(argsNoExt.includes("--disable-extensions"), true);
  } finally {
    if (prevOverride === undefined) delete process.env.COPILOT_HUB_EDGE_PROFILE_DIR;
    else process.env.COPILOT_HUB_EDGE_PROFILE_DIR = prevOverride;
    if (prevDisable === undefined) delete process.env.COPILOT_HUB_EDGE_DISABLE_EXTENSIONS;
    else process.env.COPILOT_HUB_EDGE_DISABLE_EXTENSIONS = prevDisable;
  }
});

test("CDP.matchesCopilot は m365 <-> copilot.cloud 転送タブを一致させ、personal は account 空でも Copilot 接続を許可（SharePoint は従来どおり拒否）", async (t) => {
  const redirected: Target[] = [
    {
      id: "ccm-1",
      type: "page",
      url: "https://copilot.cloud.microsoft/chat?es=SSR&redirfrom=mcmToCcm",
      webSocketDebuggerUrl: "ws://127.0.0.1:9222/devtools/page/ccm-1",
    },
    {
      id: "ccm-conv",
      type: "page",
      url: "https://copilot.cloud.microsoft/chat/conversation/4c510778-c225-48e6-8acd-4c76412b6ca9",
      webSocketDebuggerUrl: "ws://127.0.0.1:9222/devtools/page/ccm-conv",
    },
  ];
  assert.equal(
    CDP.matchesCopilot(redirected, "https://m365.cloud.microsoft/chat").length,
    2,
  );
  // www.microsoft365.com は完全一致のみ（copilot.cloud と交差一致しない）
  assert.equal(
    CDP.matchesCopilot(redirected, "https://www.microsoft365.com/chat").length,
    0,
  );

  // personal + account 空：SharePoint URL への接続は依然 SETUP_REQUIRED
  const personalEmpty = settingsSchema.parse({
    accountKind: "personal",
    account: "",
    automation: true,
    site: "https://example.invalid/sites/team",
  });
  await assert.rejects(
    CDP.connect(personalEmpty, personalEmpty.site),
    { code: "SETUP_REQUIRED" },
  );

  // personal + account 空：Copilot URL への接続は SETUP_REQUIRED にせずターゲット照合へ進む
  t.mock.method(CDP, "targets", async () => []);
  await assert.rejects(
    CDP.connect(personalEmpty, personalEmpty.copilotUrl),
    { code: "TARGET_MISMATCH" },
  );
});
