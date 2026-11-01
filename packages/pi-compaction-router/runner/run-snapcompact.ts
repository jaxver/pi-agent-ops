import { compact, getPreservedArchive, historyBlocks } from "@oh-my-pi/snapcompact";

const payload = JSON.parse(await Bun.stdin.text());

if (payload.mode === "history") {
  const archive = getPreservedArchive(payload.preserveData);
  if (!archive) throw new Error("snapcompact preserveData has no archive");
  console.log(JSON.stringify({ blocks: historyBlocks(archive, { maxFrameDataBytes: payload.maxFrameDataBytes }) }));
} else {
  const result = await compact(
    {
      firstKeptEntryId: payload.firstKeptEntryId,
      messagesToSummarize: payload.messagesToSummarize,
      turnPrefixMessages: payload.turnPrefixMessages,
      tokensBefore: payload.tokensBefore,
      previousSummary: payload.previousSummary,
      previousPreserveData: payload.previousPreserveData,
      fileOps: {
        read: new Set(payload.fileOps?.read ?? []),
        written: new Set(payload.fileOps?.written ?? []),
        edited: new Set(payload.fileOps?.edited ?? []),
      },
    },
    { model: payload.model, convertToLlm: (m) => m },
  );
  console.log(JSON.stringify(result));
}
