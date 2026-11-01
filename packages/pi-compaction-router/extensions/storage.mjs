import { closeSync, existsSync, fsyncSync, mkdirSync, openSync, readFileSync, renameSync, unlinkSync, writeSync, chmodSync } from "node:fs";
import { randomUUID } from "node:crypto";

export function sidecarDir(sessionFile) {
  return `${sessionFile}.snapcompact`;
}

export function sidecarPath(sessionFile, archiveId) {
  return `${sidecarDir(sessionFile)}/${archiveId}.json`;
}

export function writeArchiveAtomic(sessionFile, archiveId, preserveData) {
  const dir = sidecarDir(sessionFile);
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  chmodSync(dir, 0o700);
  const target = sidecarPath(sessionFile, archiveId);
  const temp = `${target}.${process.pid}.${randomUUID()}.tmp`;
  const data = `${JSON.stringify(preserveData)}\n`;
  const fd = openSync(temp, "wx", 0o600);
  try {
    writeSync(fd, data, undefined, "utf8");
    fsyncSync(fd);
  } finally {
    closeSync(fd);
  }
  chmodSync(temp, 0o600);
  renameSync(temp, target);
  return target;
}

export function readArchive(sessionFile, archiveId) {
  const path = sidecarPath(sessionFile, archiveId);
  if (!existsSync(path)) return undefined;
  const value = JSON.parse(readFileSync(path, "utf8"));
  if (!value || typeof value !== "object" || Array.isArray(value)) throw new Error("archive is not an object");
  return value;
}

export function removeArchive(sessionFile, archiveId) {
  try {
    unlinkSync(sidecarPath(sessionFile, archiveId));
  } catch (error) {
    if (error?.code !== "ENOENT") throw error;
  }
}
