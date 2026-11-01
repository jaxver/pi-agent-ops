import assert from "node:assert/strict";
import { mkdtemp, readFile, stat } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { isExplicitVccCompaction, insertHistoryBlocks } from "../extensions/pure.mjs";
import { sidecarDir, sidecarPath, writeArchiveAtomic } from "../extensions/storage.mjs";

assert.equal(isExplicitVccCompaction("__pi_vcc__"), true);
assert.equal(isExplicitVccCompaction("__pi_vcc__ keep:2"), true);
assert.equal(isExplicitVccCompaction("keep:2"), false);
assert.equal(isExplicitVccCompaction("__pi_vcc__x"), false);


const dir = await mkdtemp(join(tmpdir(), "compaction-router-"));
const sessionFile = join(dir, "session.jsonl");
const preserveData = { snapcompact: { frames: [{ data: "base64-frame" }], totalChars: 12 } };
const archiveId = "archive-1";
const archiveFile = writeArchiveAtomic(sessionFile, archiveId, preserveData);
assert.deepEqual(JSON.parse(await readFile(archiveFile, "utf8")), preserveData);
assert.equal((await stat(sidecarDir(sessionFile))).mode & 0o777, 0o700);
assert.equal((await stat(sidecarPath(sessionFile, archiveId))).mode & 0o777, 0o600);

const summary = { role: "compactionSummary", summary: "<summary>old</summary>", timestamp: 123 };
const messages = [{ role: "assistant", content: [{ type: "text", text: "before" }] }, summary, { role: "user", content: [{ type: "text", text: "after" }] }];
const blocks = [{ type: "text", text: "archived text" }, { type: "image", data: "frame", mimeType: "image/png" }];
const inserted = insertHistoryBlocks(messages, blocks);
assert.equal(inserted.length, messages.length);
assert.equal(inserted[1].role, "custom");
assert.equal(inserted[1].customType, "snapcompact-history");
assert.match(inserted[1].content[0].text, /<summary>old<\/summary>/);
assert.deepEqual(inserted[1].content.slice(1), blocks);
assert.equal(inserted[0], messages[0]);
assert.equal(messages[1], summary);

import { countImageParts, countImagesInMessages, dropImageParts, trimOldestImages, IMAGE_LIMIT_NOTE } from "../extensions/pure.mjs";

const img = (data) => ({ type: "image", data, mimeType: "image/png" });
assert.equal(countImageParts([{ type: "text", text: "x" }, img("a"), img("b")]), 2);
assert.equal(countImageParts(undefined), 0);

const droppedOne = dropImageParts([img("a"), { type: "text", text: "mid" }, img("b")], 1);
assert.equal(droppedOne.dropped, 1);
assert.equal(droppedOne.parts[0].type, "text");
assert.equal(droppedOne.parts[0].text, IMAGE_LIMIT_NOTE);
assert.equal(droppedOne.parts[2].data, "b");
assert.equal(droppedOne.parts[1].type, "text");
assert.deepEqual(dropImageParts([img("a")], 0), { parts: [img("a")], dropped: 0, touched: false });

const conv = [
  { role: "user", content: [img("old-1")] },
  { role: "assistant", content: [{ type: "text", text: "reply" }] },
  { role: "user", content: [img("old-2"), img("keep-1")] },
  { role: "user", content: [img("keep-2")] },
];
const trimmed = trimOldestImages(conv, 2);
assert.equal(trimmed.dropped, 2);
assert.equal(countImagesInMessages(trimmed.messages), 2);
assert.equal(trimmed.messages[0].content[0].text, IMAGE_LIMIT_NOTE);
assert.equal(trimmed.messages[2].content[0].text, IMAGE_LIMIT_NOTE);
assert.equal(trimmed.messages[2].content[1].data, "keep-1");
assert.equal(trimmed.messages[3].content[0].data, "keep-2");
const untouched = trimOldestImages(conv, 10);
assert.equal(untouched.dropped, 0);
assert.equal(untouched.messages, conv);

assert.equal(countImagesInMessages(conv), 4);

import { ARCHIVE_IMAGE_LIMIT_NOTE, SNAP_ARCHIVE_TYPE, capArchiveImages, findActiveSnapArchiveReference, findLatestSnapArchiveReference, trimBlocksByChars } from "../extensions/pure.mjs";

const marker = (archiveId) => ({ type: "custom", customType: SNAP_ARCHIVE_TYPE, data: { archiveId, sessionFile: "/s.jsonl" } });
const vccCompact = (compactor = "pi-vcc") => ({ type: "compaction", details: { compactor } });

// The marker follows its own compaction, so zero later compactions means active.
assert.deepEqual(findActiveSnapArchiveReference([vccCompact(), marker("a1")]), {
  archiveId: "a1",
  sessionFile: "/s.jsonl",
});
assert.equal(findActiveSnapArchiveReference([vccCompact(), marker("a1"), vccCompact()]), undefined, "a later compaction supersedes the archive");
assert.deepEqual(
  findActiveSnapArchiveReference([vccCompact(), marker("a1"), vccCompact(), { type: "message", message: { role: "user" } }, marker("a2")]),
  { archiveId: "a2", sessionFile: "/s.jsonl" },
  "the newest marker wins",
);
assert.equal(findActiveSnapArchiveReference([]), undefined);
assert.equal(findActiveSnapArchiveReference([{ type: "message" }]), undefined);
assert.deepEqual(
  findLatestSnapArchiveReference([vccCompact(), marker("a1"), vccCompact()]),
  { archiveId: "a1", sessionFile: "/s.jsonl" },
  "latest ignores supersession so re-compaction can fold the old archive in",
);


// Archive frames: keep the newest, collapse every dropped frame into ONE note.
const frameBlock = (id) => ({ type: "image", data: id, mimeType: "image/png" });
const archive = [frameBlock("f1"), { type: "text", text: "middle" }, frameBlock("f2"), frameBlock("f3")];
const capped = capArchiveImages(archive, 2);
assert.equal(capped.dropped, 1, "only the oldest frame drops");
assert.equal(capped.blocks.filter((b) => b.type === "text").length, 2, "one note, not one per dropped frame");
assert.equal(capped.blocks[0].text, ARCHIVE_IMAGE_LIMIT_NOTE, "note sits where the dropped frames were");
assert.deepEqual(capped.blocks.filter((b) => b.type === "image").map((b) => b.data), ["f2", "f3"], "newest frames survive");
assert.equal(capArchiveImages(archive, 10).blocks, archive, "under budget leaves blocks untouched");
assert.equal(capArchiveImages(archive, 2).blocks.some((b) => b.data === "f1"), false);

// Text budget: keep newest text blocks within maxChars, replace dropped with one note.
const bigBlocks = [
  { type: "text", text: "a".repeat(100) },
  { type: "image", data: "frame-1", mimeType: "image/png" },
  { type: "text", text: "b".repeat(100) },
  { type: "text", text: "c".repeat(30) },
];
const wholeFit = trimBlocksByChars(bigBlocks, 1000);
assert.equal(wholeFit.droppedCount, 0);
assert.equal(wholeFit.blocks, bigBlocks);
const trimmedBlocks = trimBlocksByChars(bigBlocks, 130);
assert.equal(trimmedBlocks.droppedCount, 1, "only the oldest text block drops (b+c fill the 130-char budget)");
assert.equal(trimmedBlocks.blocks.length, bigBlocks.length, "note replaces the dropped block, count preserved");
assert.equal(trimmedBlocks.blocks[0].text, "[older archived sections omitted to fit the history budget]");
assert.equal(trimmedBlocks.blocks.filter((b) => b.type === "text" && b.text.includes("aaa")) .length, 0);
assert.equal(trimmedBlocks.blocks.some((b) => b.type === "image" && b.data === "frame-1"), true, "images pass through");
assert.equal(trimmedBlocks.blocks.some((b) => b.type === "text" && b.text === "c".repeat(30)), true, "newest small text kept");
console.log("compaction-router pure-helper checks passed");
