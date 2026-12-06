import { describe, test } from "node:test";
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import {
  AttachmentStaging,
  deduplicateFileName,
  sanitizeFileName,
} from "../apps/server/src/attachments/staging";
import { Fault, Store } from "../apps/server/src/db/store";

function setupStaging(
  t: { after: (fn: () => void) => void },
  opts?: { maxFiles?: number; maxFileBytes?: number; maxTotalBytes?: number; now?: () => number },
) {
  const dir = mkdtempSync(join(tmpdir(), "hub-attach-"));
  const db = new Store(":memory:");
  const stagingDir = join(dir, "staging");
  const staging = new AttachmentStaging(db, stagingDir, {
    limits: {
      maxFiles: opts?.maxFiles,
      maxFileBytes: opts?.maxFileBytes,
      maxTotalBytes: opts?.maxTotalBytes,
    },
    now: opts?.now,
  });
  db.put("thread", { id: "th-1", title: "添付テスト", created: 100 });
  t.after(() => {
    db.db.close();
    rmSync(dir, { recursive: true, force: true });
  });
  return { dir, db, stagingDir, staging };
}

async function assertFaultCode(
  fn: () => Promise<unknown>,
  expectedCode: string,
) {
  await assert.rejects(
    fn,
    (err: unknown) => err instanceof Fault && err.code === expectedCode,
    `expected Fault(${expectedCode})`,
  );
}

describe("attachment safe naming and validation", () => {
  test("sanitizeFileName strips path traversal, control chars, trailing dots/spaces, and reserved names", () => {
    assert.equal(sanitizeFileName("../../etc/passwd.txt"), "passwd.txt");
    assert.equal(sanitizeFileName("C:\\Users\\demo\\report.pdf"), "report.pdf");
    assert.equal(sanitizeFileName("hello\u0000world\u001f.md"), "helloworld.md");
    assert.equal(sanitizeFileName("report.pdf...  "), "report.pdf");
    assert.equal(sanitizeFileName("CON.txt"), "_CON.txt");
    assert.equal(sanitizeFileName("nul.pdf"), "_nul.pdf");

    const longName = "a".repeat(300) + ".docx";
    const truncated = sanitizeFileName(longName);
    assert.ok(truncated.length <= 255);
    assert.ok(truncated.endsWith(".docx"));

    assert.throws(
      () => sanitizeFileName("malware.exe"),
      (err: unknown) =>
        err instanceof Fault && err.code === "UNSUPPORTED_EXTENSION",
    );
    assert.throws(
      () => sanitizeFileName("movie.mp4"),
      (err: unknown) =>
        err instanceof Fault && err.code === "UNSUPPORTED_EXTENSION",
    );
    assert.throws(
      () => sanitizeFileName("..."),
      (err: unknown) =>
        err instanceof Fault && err.code === "INVALID_FILENAME",
    );
  });

  test("deduplicateFileName appends (2), (3) for collisions", () => {
    const used = new Set<string>();
    assert.equal(deduplicateFileName("spec.pdf", used), "spec.pdf");
    assert.equal(deduplicateFileName("spec.pdf", used), "spec (2).pdf");
    assert.equal(deduplicateFileName("SPEC.PDF", used), "SPEC (3).PDF");
  });

  test("stages bytes with SHA-256, validates empty/size/total/count/duplicate, and aborts oversized streams", async (t) => {
    const { staging, stagingDir } = setupStaging(t, {
      maxFiles: 3,
      maxFileBytes: 100,
      maxTotalBytes: 180,
    });

    const data1 = new TextEncoder().encode("hello attachment");
    const a1 = await staging.stageBuffer("th-1", "notes.txt", data1);
    assert.equal(a1.name, "notes.txt");
    assert.equal(a1.size, data1.byteLength);
    assert.equal(
      a1.sha256,
      createHash("sha256").update(data1).digest("hex"),
    );

    // 0-byte rejected
    await assertFaultCode(
      () => staging.stageBuffer("th-1", "empty.txt", new Uint8Array(0)),
      "EMPTY_FILE",
    );

    // Duplicate name rejected (case-insensitive)
    await assertFaultCode(
      () =>
        staging.stageBuffer(
          "th-1",
          "NOTES.TXT",
          new TextEncoder().encode("dup"),
        ),
      "DUPLICATE_FILENAME",
    );

    // Oversized stream aborted mid-stream without leaving files behind
    let chunksPulled = 0;
    const bigStream = new ReadableStream<Uint8Array>({
      pull(controller) {
        chunksPulled++;
        if (chunksPulled <= 10) {
          controller.enqueue(new Uint8Array(30));
        } else {
          controller.close();
        }
      },
    });
    await assertFaultCode(
      () => staging.stageStream("th-1", "big.pdf", bigStream),
      "FILE_TOO_LARGE",
    );
    assert.ok(chunksPulled <= 5, `stream should abort early, pulled=${chunksPulled}`);

    // Total size exceeded
    await staging.stageBuffer("th-1", "p1.pdf", new Uint8Array(90));
    await assertFaultCode(
      () => staging.stageBuffer("th-1", "p2.pdf", new Uint8Array(90)),
      "TOTAL_SIZE_EXCEEDED",
    );

    // Count exceeded (currently 2 drafts: notes.txt + p1.pdf; add 3rd -> ok; 4th -> TOO_MANY_FILES)
    await staging.stageBuffer("th-1", "p3.md", new Uint8Array(10));
    await assertFaultCode(
      () => staging.stageBuffer("th-1", "p4.md", new Uint8Array(10)),
      "TOO_MANY_FILES",
    );

    // Bind to run & prevent draft deletion once bound
    const bound = staging.bindToRun("th-1", "run-1", [a1.id]);
    assert.equal(bound.length, 1);
    assert.equal(bound[0].runId, "run-1");
    assert.throws(
      () => staging.deleteDraft(a1.id),
      (err: unknown) =>
        err instanceof Fault && err.code === "ATTACHMENT_IN_USE",
    );

    const resolved = staging.resolveForRun("run-1");
    assert.equal(resolved.length, 1);
    assert.ok(resolved[0].path.startsWith(stagingDir));
    assert.ok(existsSync(resolved[0].path));
  });

  test("rejects symlink inside staging directory and path traversal segments", async (t) => {
    const { staging, stagingDir, dir } = setupStaging(t);
    assert.throws(
      () => staging.verifyContainedPath("..", "outside.txt"),
      (err: unknown) =>
        err instanceof Fault && err.code === "PATH_OUTSIDE_STAGING",
    );

    // Attempt symlink rejection test (create junction/symlink if permitted on Windows)
    const outsideDir = join(dir, "outside");
    mkdirSync(outsideDir, { recursive: true });
    writeFileSync(join(outsideDir, "secret.txt"), "secret");
    mkdirSync(join(stagingDir, "th-1"), { recursive: true });
    const linkPath = join(stagingDir, "th-1", "link-att");
    let linked = false;
    try {
      symlinkSync(outsideDir, linkPath, "junction");
      linked = true;
    } catch {
      // If OS denies symlink/junction creation in unprivileged env, skip symlink assertion
    }
    if (linked) {
      assert.throws(
        () => staging.verifyContainedPath("th-1", "link-att", "secret.txt"),
        (err: unknown) =>
          err instanceof Fault && err.code === "SYMLINK_REJECTED",
      );
    }
  });

  test("cleans up staged files for closed runs older than 7 days", async (t) => {
    const now = 10 * 24 * 3600 * 1000;
    const { staging } = setupStaging(t, { now: () => now });
    const oldAtt = await staging.stageBuffer(
      "th-1",
      "old.pdf",
      new TextEncoder().encode("old"),
    );
    const recentAtt = await staging.stageBuffer(
      "th-1",
      "recent.pdf",
      new TextEncoder().encode("recent"),
    );
    staging.bindToRun("th-1", "run-old", [oldAtt.id]);
    staging.bindToRun("th-1", "run-recent", [recentAtt.id]);

    const oldPath = staging.resolveForRun("run-old")[0].path;
    const recentPath = staging.resolveForRun("run-recent")[0].path;

    const removed = staging.cleanupExpired([
      { id: "run-old", finishedAt: now - 8 * 24 * 3600 * 1000 },
      { id: "run-recent", finishedAt: now - 2 * 24 * 3600 * 1000 },
    ]);
    assert.equal(removed, 1);
    assert.equal(existsSync(oldPath), false);
    assert.equal(existsSync(recentPath), true);
  });
});
