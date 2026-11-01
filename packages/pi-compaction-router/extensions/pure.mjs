const COMPACTION_PREFIX = "The conversation history before this point was compacted into the following summary:";
const COMPACTION_SUFFIX = "\n\n---\n\n";
const VCC_MARKER = "__pi_vcc__";

export function isExplicitVccCompaction(customInstructions) {
  if (typeof customInstructions !== "string") return false;
  const trimmed = customInstructions.trim();
  return trimmed === VCC_MARKER || trimmed.startsWith(`${VCC_MARKER} `);
}

/** Custom entry the router appends to remember which sidecar holds a compaction's archive. */
export const SNAP_ARCHIVE_TYPE = "compaction-router-archive";

/**
 * Locate the sidecar archive for the branch. The marker is a custom entry, not
 * compaction `details`, because pi-vcc owns the compaction entry itself: this
 * router runs after it and only contributes the archive.
 *
 * The marker is written AFTER its compaction, so a still-active archive has zero
 * compactions following it. Any later compaction (pi-vcc, pi-cc-compact, native)
 * supersedes the archive and re-injecting would duplicate stale context on every
 * request — seen as anthropic threads resuming at ~80% right after compaction.
 */
export function findSnapArchiveReference(branchEntries, options = {}) {
  const activeOnly = options.activeOnly !== false;
  let reference;
  let referenceIndex = -1;
  for (let i = 0; i < (branchEntries?.length ?? 0); i++) {
    const entry = branchEntries[i];
    if (entry?.type !== "custom" || entry.customType !== SNAP_ARCHIVE_TYPE) continue;
    const data = entry.data;
    if (typeof data?.archiveId !== "string" || !data.archiveId) continue;
    reference = {
      archiveId: data.archiveId,
      sessionFile: typeof data.sessionFile === "string" ? data.sessionFile : undefined,
    };
    referenceIndex = i;
  }
  if (!reference || !activeOnly) return reference;
  let compactionsAfter = 0;
  for (let i = referenceIndex + 1; i < branchEntries.length; i++) {
    if (branchEntries[i]?.type === "compaction") compactionsAfter++;
  }
  return compactionsAfter === 0 ? reference : undefined;
}

/** Latest archive on the branch, superseded or not — used as re-compaction input. */
export function findLatestSnapArchiveReference(branchEntries) {
  return findSnapArchiveReference(branchEntries, { activeOnly: false });
}

export function findActiveSnapArchiveReference(branchEntries) {
  return findSnapArchiveReference(branchEntries, { activeOnly: true });
}

/**
 * Keep the newest text blocks whose combined size fits `maxChars`; older text blocks are
 * replaced by a single note. Non-text blocks (images) pass through unchanged.
 */
export function trimBlocksByChars(blocks, maxChars) {
  if (!Array.isArray(blocks)) return { blocks, droppedCount: 0 };
  const totalChars = blocks.reduce((sum, b) => sum + (b?.type === "text" && typeof b.text === "string" ? b.text.length : 0), 0);
  if (totalChars <= maxChars) return { blocks, droppedCount: 0 };
  let budget = maxChars;
  const keep = new Set();
  for (let i = blocks.length - 1; i >= 0; i--) {
    const b = blocks[i];
    if (b?.type !== "text" || typeof b.text !== "string") continue;
    if (b.text.length <= budget) {
      keep.add(b);
      budget -= b.text.length;
    }
  }
  const kept = [];
  let dropped = 0;
  let noteInserted = false;
  for (const b of blocks) {
    if (b?.type === "text" && typeof b.text === "string" && !keep.has(b)) {
      dropped++;
      if (!noteInserted) {
        kept.push({ type: "text", text: `[older archived sections omitted to fit the history budget]` });
        noteInserted = true;
      }
      continue;
    }
    kept.push(b);
  }
  return { blocks: kept, droppedCount: dropped };
}

function isConvertedCompactionSummary(message) {
  if (message?.role !== "user") return false;
  const content = Array.isArray(message.content) ? message.content : [{ type: "text", text: message.content }];
  return content.some((part) => part?.type === "text" && part.text?.includes(COMPACTION_PREFIX));
}

export function insertHistoryBlocks(messages, blocks) {
  if (!Array.isArray(blocks) || blocks.length === 0) return undefined;
  const index = messages.findIndex((message) => message?.role === "compactionSummary" || isConvertedCompactionSummary(message));
  if (index < 0) return undefined;
  const current = messages[index];
  const next = messages.slice();

  if (current.role === "compactionSummary") {
    next[index] = {
      role: "custom",
      customType: "snapcompact-history",
      content: [
        { type: "text", text: `${COMPACTION_PREFIX}\n\n${current.summary}${COMPACTION_SUFFIX}` },
        ...blocks,
      ],
      display: false,
      details: { archiveInjected: true },
      timestamp: current.timestamp,
    };
    return next;
  }

  const content = Array.isArray(current.content)
    ? current.content.slice()
    : [{ type: "text", text: String(current.content ?? "") }];
  content.push(...blocks);
  next[index] = { ...current, content };
  return next;
}

export const IMAGE_LIMIT_NOTE = "[image omitted: kept context within the model's image limit]";

export function countImageParts(parts) {
  let count = 0;
  for (const part of parts ?? []) if (part?.type === "image") count++;
  return count;
}

/** Replace the first `drop` image parts (oldest first) with a text note. */
export function dropImageParts(parts, drop) {
  if (!(drop > 0)) return { parts, dropped: 0, touched: false };
  let remaining = drop;
  let touched = false;
  const next = (parts ?? []).map((part) => {
    if (part?.type !== "image" || remaining <= 0) return part;
    remaining--;
    touched = true;
    return { type: "text", text: IMAGE_LIMIT_NOTE };
  });
  return { parts: next, dropped: drop - remaining, touched };
}

export function countImagesInMessages(messages) {
  let count = 0;
  for (const message of messages ?? []) {
    if (Array.isArray(message?.content)) count += countImageParts(message.content);
  }
  return count;
}

/** Keep only the newest `keep` images across the message list; older images become text notes. */
export function trimOldestImages(messages, keep) {
  const total = countImagesInMessages(messages);
  let remaining = Math.max(0, total - keep);
  if (!remaining) return { messages, dropped: 0 };
  let dropped = 0;
  const next = (messages ?? []).map((message) => {
    if (remaining <= 0 || !Array.isArray(message?.content) || !message.content.some((part) => part?.type === "image")) return message;
    const result = dropImageParts(message.content, remaining);
    remaining -= result.dropped;
    if (!result.touched) return message;
    dropped += result.dropped;
    return { ...message, content: result.parts };
  });
  return { messages: next, dropped };
}

export const ARCHIVE_IMAGE_LIMIT_NOTE = "[older archived image frames omitted to stay under the model's image limit]";

/**
 * Keep the newest `keep` archive images (the newest history matters most) and
 * replace every dropped frame with ONE note at that position. Dropping them one
 * note per frame flooded the request with dozens of identical text parts.
 */
export function capArchiveImages(blocks, keep) {
  if (!Array.isArray(blocks)) return { blocks, dropped: 0 };
  const total = countImageParts(blocks);
  const drop = Math.max(0, total - Math.max(0, keep));
  if (!drop) return { blocks, dropped: 0 };
  // Images to keep are the LAST `keep` ones; drop that many from the front.
  const imageIndexes = [];
  for (let i = 0; i < blocks.length; i++) if (blocks[i]?.type === "image") imageIndexes.push(i);
  const dropIndexes = new Set(imageIndexes.slice(0, drop));
  const kept = [];
  let noteInserted = false;
  for (let i = 0; i < blocks.length; i++) {
    if (dropIndexes.has(i)) {
      if (!noteInserted) {
        kept.push({ type: "text", text: ARCHIVE_IMAGE_LIMIT_NOTE });
        noteInserted = true;
      }
      continue;
    }
    kept.push(blocks[i]);
  }
  return { blocks: kept, dropped: drop };
}
