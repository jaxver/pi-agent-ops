import { mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

/** Keep the last `maxBytes` bytes of `text` without splitting a UTF-8 character. */
function takeTailByBytes(text: string, maxBytes: number): string {
	if (maxBytes <= 0) return "";
	const chars = Array.from(text);
	const kept: string[] = [];
	let bytes = 0;
	for (let i = chars.length - 1; i >= 0; i--) {
		const charBytes = Buffer.byteLength(chars[i], "utf8");
		if (bytes + charBytes > maxBytes) break;
		kept.push(chars[i]);
		bytes += charBytes;
	}
	return kept.reverse().join("");
}

/** Keep the first `maxBytes` bytes of `text` without splitting a UTF-8 character. */
function takeHeadByBytes(text: string, maxBytes: number): string {
	if (maxBytes <= 0) return "";
	let bytes = 0;
	let out = "";
	for (const char of text) {
		const charBytes = Buffer.byteLength(char, "utf8");
		if (bytes + charBytes > maxBytes) break;
		out += char;
		bytes += charBytes;
	}
	return out;
}

function saveFullText(text: string): string | undefined {
	try {
		const dir = mkdtempSync(join(tmpdir(), "pi-bg-jobs-"));
		const path = join(dir, "wake.txt");
		writeFileSync(path, text, { encoding: "utf8", mode: 0o600 });
		return path;
	} catch {
		return undefined;
	}
}

/**
 * Cap `text` to `maxBytes`, keeping the tail (the end of a job log is the part
 * that matters) and spilling the full text to a private temp file. `maxBytes`
 * of 0 or less disables the cap.
 */
export function capTextKeepTail(text: string, maxBytes: number): string {
	if (!Number.isSafeInteger(maxBytes) || maxBytes <= 0) return text;
	const originalBytes = Buffer.byteLength(text, "utf8");
	if (originalBytes <= maxBytes) return text;
	const fullPath = saveFullText(text);
	const marker = `\n\n[truncated: original ${originalBytes} bytes; full output${fullPath ? `: ${fullPath}` : " not saved"}]`;
	const markerBytes = Buffer.byteLength(marker, "utf8");
	if (markerBytes >= maxBytes) return takeHeadByBytes(marker, maxBytes);
	return `${takeTailByBytes(text, maxBytes - markerBytes)}${marker}`;
}
