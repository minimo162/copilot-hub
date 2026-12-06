import { test } from "node:test";
import assert from "node:assert/strict";
import { ATTACH_EXTENSIONS, ATTACH_LIMITS } from "@hub/contracts";
import {
  acceptAttribute,
  acceptedKinds,
  attachLimitText,
  extensionOf,
  rejectReason,
  screenAttachments,
} from "../apps/web/src/lib/attach.ts";
import { formatBytes } from "../apps/web/src/lib/format.ts";

const MB = 1024 * 1024;

test("extensionOf: 小文字・ドット付き。拡張子なし・末尾ドット・先頭ドットは空", () => {
  assert.equal(extensionOf("議事録.PDF"), ".pdf");
  assert.equal(extensionOf("a.b.Docx"), ".docx");
  assert.equal(extensionOf("README"), "");
  assert.equal(extensionOf("末尾ドット."), "");
  assert.equal(extensionOf(".env"), "");
  assert.equal(extensionOf("dir/sub/file.txt"), ".txt");
});

test("screenAttachments: 各除外理由（フォルダ・0 バイト・拡張子・サイズ・同名）", () => {
  const r = screenAttachments(
    [{ name: "既存.xlsx", size: 10 }],
    [
      { name: "フォルダ", size: 0, isDirectory: true },
      { name: "空.txt", size: 0 },
      { name: "音声.m4a", size: 100 },
      { name: "巨大.pdf", size: ATTACH_LIMITS.maxFileBytes + 1 },
      { name: "既存.XLSX", size: 20 },
      { name: "ok.pdf", size: 100 },
    ],
  );
  assert.deepEqual(
    r.rejected.map((x) => x.code),
    ["folder", "empty", "extension", "too_large", "duplicate"],
  );
  assert.deepEqual(
    r.accepted.map((x) => x.name),
    ["ok.pdf"],
  );
});

test("screenAttachments: ちょうど上限は受け付け、超えた分だけ除外（件数）", () => {
  const existing = Array.from({ length: ATTACH_LIMITS.maxFiles - 1 }, (_, i) => ({ name: `f${i}.txt`, size: 1 }));
  const r = screenAttachments(existing, [
    { name: "last.txt", size: 1 },
    { name: "over.txt", size: 1 },
  ]);
  assert.deepEqual(r.accepted.map((x) => x.name), ["last.txt"]);
  assert.equal(r.rejected[0].code, "too_many");
});

test("screenAttachments: 合計上限は受け付けた順に積み上げて判定", () => {
  const per = ATTACH_LIMITS.maxFileBytes; // 50 MiB
  const existing = [
    { name: "a.pdf", size: per },
    { name: "b.pdf", size: per },
    { name: "c.pdf", size: per },
  ];
  const r = screenAttachments(existing, [
    { name: "d.pdf", size: per },
    { name: "e.pdf", size: 1 },
  ]);
  assert.deepEqual(r.accepted.map((x) => x.name), ["d.pdf"]);
  assert.equal(r.rejected[0].code, "total_exceeded");
  // 1 ファイル上限ちょうどは受け付ける
  assert.equal(screenAttachments([], [{ name: "x.pdf", size: per }]).accepted.length, 1);
});

test("screenAttachments: 同じ一括内の同名も重複として除外", () => {
  const r = screenAttachments([], [
    { name: "同じ.txt", size: 1 },
    { name: "同じ.txt", size: 2 },
  ]);
  assert.equal(r.accepted.length, 1);
  assert.equal(r.rejected[0].code, "duplicate");
});

test("文言は契約の上限定数から生成される（数値が一致）", () => {
  const limitText = attachLimitText();
  assert.ok(limitText.includes(`${ATTACH_LIMITS.maxFiles} 件`));
  assert.ok(limitText.includes(formatBytes(ATTACH_LIMITS.maxFileBytes)));
  assert.ok(limitText.includes(formatBytes(ATTACH_LIMITS.maxTotalBytes)));
  assert.equal(formatBytes(ATTACH_LIMITS.maxFileBytes), `${ATTACH_LIMITS.maxFileBytes / MB} MB`);
  assert.equal(formatBytes(ATTACH_LIMITS.maxTotalBytes), `${ATTACH_LIMITS.maxTotalBytes / MB} MB`);
  assert.ok(rejectReason("too_many", { name: "x", size: 1 }).includes(String(ATTACH_LIMITS.maxFiles)));
  assert.ok(rejectReason("too_large", { name: "x", size: 60 * MB }).includes(formatBytes(ATTACH_LIMITS.maxFileBytes)));
  assert.ok(rejectReason("total_exceeded", { name: "x", size: 1 }).includes(formatBytes(ATTACH_LIMITS.maxTotalBytes)));
  // 差し替えた上限でも文言が追従する
  const custom = { maxFiles: 3, maxFileBytes: 5 * MB, maxTotalBytes: 8 * MB };
  assert.equal(attachLimitText(custom), "3 件・1 ファイル 5 MB・合計 8 MB まで");
});

test("accept 属性と受付形式の表記は ATTACH_EXTENSIONS から生成", () => {
  assert.equal(acceptAttribute(), ATTACH_EXTENSIONS.join(","));
  const kinds = acceptedKinds();
  assert.ok(kinds.includes("PDF"));
  assert.ok(kinds.includes("画像"));
  // 分類表に無い拡張子もそのまま出る（黙って落とさない）
  assert.ok(acceptedKinds([".pdf", ".rtf"]).includes(".rtf"));
  // 受付拡張子は必ずスクリーニングを通る
  for (const ext of ATTACH_EXTENSIONS) {
    assert.equal(screenAttachments([], [{ name: `a${ext}`, size: 1 }]).accepted.length, 1, ext);
  }
});
