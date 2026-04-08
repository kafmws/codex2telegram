import { open, readFile, readdir, stat } from "node:fs/promises";
import path from "node:path";

export interface JsonlSnapshotEntry {
  size: number;
  mtimeMs: number;
}

export interface PromptMatch {
  path: string;
  offset: number;
}

interface SessionMetaPayload {
  id?: string;
  timestamp?: string;
  cwd?: string;
}

interface SessionMetaEvent {
  type?: string;
  payload?: SessionMetaPayload;
}

interface UserMessageEvent {
  type?: string;
  payload?: {
    type?: string;
    message?: string;
  };
}

interface SessionIndexEntry {
  id?: string;
  thread_name?: string;
  updated_at?: string;
}

export interface ResolvedCodexSessionReference {
  id: string;
  matchedBy: "id" | "thread_name";
  threadName?: string;
  transcriptFile?: string;
}

async function walkJsonlFiles(rootDir: string, found: string[]): Promise<void> {
  let entries;
  try {
    entries = await readdir(rootDir, { withFileTypes: true });
  } catch (error) {
    const err = error as NodeJS.ErrnoException;
    if (err.code === "ENOENT") {
      return;
    }
    throw error;
  }

  for (const entry of entries) {
    const fullPath = path.join(rootDir, entry.name);
    if (entry.isDirectory()) {
      await walkJsonlFiles(fullPath, found);
      continue;
    }

    if (entry.isFile() && entry.name.endsWith(".jsonl")) {
      found.push(fullPath);
    }
  }
}

async function readPrefix(filePath: string, bytes = 16_384): Promise<string> {
  const handle = await open(filePath, "r");

  try {
    const buffer = Buffer.alloc(bytes);
    const { bytesRead } = await handle.read(buffer, 0, buffer.length, 0);
    return buffer.toString("utf8", 0, bytesRead);
  } finally {
    await handle.close();
  }
}

async function readRange(filePath: string, start: number, length: number): Promise<string> {
  const handle = await open(filePath, "r");

  try {
    const buffer = Buffer.alloc(length);
    const { bytesRead } = await handle.read(buffer, 0, length, start);
    return buffer.toString("utf8", 0, bytesRead);
  } finally {
    await handle.close();
  }
}

function parseSessionMeta(prefix: string): SessionMetaPayload | undefined {
  const firstLine = prefix.split("\n", 1)[0];
  if (!firstLine) {
    return undefined;
  }

  try {
    const event = JSON.parse(firstLine) as SessionMetaEvent;
    if (event.type !== "session_meta") {
      return undefined;
    }

    return event.payload;
  } catch {
    return undefined;
  }
}

function lineContainsUserMessage(line: string, prompt: string): boolean {
  try {
    const event = JSON.parse(line) as UserMessageEvent;
    return event.type === "event_msg" && event.payload?.type === "user_message" && event.payload.message === prompt;
  } catch {
    return false;
  }
}

function findLastPromptOffset(content: string, prompt: string, baseOffset = 0): number | undefined {
  let offset = baseOffset;
  let matchedOffset: number | undefined;

  for (const rawLine of content.match(/.*(?:\n|$)/g) ?? []) {
    if (!rawLine) {
      continue;
    }

    const line = rawLine.endsWith("\n") ? rawLine.slice(0, -1) : rawLine;
    const nextOffset = offset + Buffer.byteLength(rawLine, "utf8");
    if (lineContainsUserMessage(line, prompt)) {
      matchedOffset = nextOffset;
    }
    offset = nextOffset;
  }

  return matchedOffset;
}

export async function listSessionJsonlFiles(rootDir: string): Promise<string[]> {
  const found: string[] = [];
  await walkJsonlFiles(rootDir, found);
  return found;
}

export async function snapshotSessionJsonlFiles(rootDir: string): Promise<Map<string, JsonlSnapshotEntry>> {
  const snapshot = new Map<string, JsonlSnapshotEntry>();
  const files = await listSessionJsonlFiles(rootDir);

  for (const filePath of files) {
    const fileStat = await stat(filePath);
    snapshot.set(filePath, {
      size: fileStat.size,
      mtimeMs: fileStat.mtimeMs
    });
  }

  return snapshot;
}

export async function waitForNewSessionJsonl(
  rootDir: string,
  existingFiles: Set<string>,
  cwd: string,
  sessionCreatedAtIso: string,
  timeoutMs: number
): Promise<string | undefined> {
  const deadline = Date.now() + timeoutMs;
  const createdAtMs = Date.parse(sessionCreatedAtIso);

  while (Date.now() < deadline) {
    const files = await listSessionJsonlFiles(rootDir);
    const candidates: Array<{ path: string; mtimeMs: number }> = [];

    for (const filePath of files) {
      if (existingFiles.has(filePath)) {
        continue;
      }

      const fileStat = await stat(filePath);
      candidates.push({ path: filePath, mtimeMs: fileStat.mtimeMs });
    }

    candidates.sort((left, right) => right.mtimeMs - left.mtimeMs);

    for (const candidate of candidates) {
      const prefix = await readPrefix(candidate.path);
      const meta = parseSessionMeta(prefix);
      if (!meta?.cwd || meta.cwd !== cwd || !meta.timestamp) {
        continue;
      }

      const metaTimestampMs = Date.parse(meta.timestamp);
      if (!Number.isFinite(metaTimestampMs) || !Number.isFinite(createdAtMs)) {
        return candidate.path;
      }

      if (Math.abs(metaTimestampMs - createdAtMs) <= 60_000) {
        return candidate.path;
      }
    }

    await new Promise((resolve) => setTimeout(resolve, 500));
  }

  return undefined;
}

export async function findSessionJsonlForPrompt(
  rootDir: string,
  beforeSnapshot: Map<string, JsonlSnapshotEntry>,
  cwd: string,
  sessionCreatedAtIso: string,
  prompt: string,
  timeoutMs: number
): Promise<PromptMatch | undefined> {
  const deadline = Date.now() + timeoutMs;
  const createdAtMs = Date.parse(sessionCreatedAtIso);

  while (Date.now() < deadline) {
    const currentSnapshot = await snapshotSessionJsonlFiles(rootDir);
    const candidates: Array<{ path: string; previousSize: number }> = [];

    for (const [filePath, entry] of currentSnapshot.entries()) {
      const previous = beforeSnapshot.get(filePath);
      if (previous && previous.size === entry.size && previous.mtimeMs === entry.mtimeMs) {
        continue;
      }

      const prefix = await readPrefix(filePath);
      const meta = parseSessionMeta(prefix);
      if (!meta?.cwd || meta.cwd !== cwd || !meta.timestamp) {
        continue;
      }

      const metaTimestampMs = Date.parse(meta.timestamp);
      if (Number.isFinite(createdAtMs) && Number.isFinite(metaTimestampMs) && Math.abs(metaTimestampMs - createdAtMs) > 60_000) {
        continue;
      }

      candidates.push({
        path: filePath,
        previousSize: previous?.size ?? 0
      });
    }

    for (const candidate of candidates) {
      const fileStat = await stat(candidate.path);
      if (fileStat.size <= 0) {
        continue;
      }

      const content = await readRange(candidate.path, 0, fileStat.size);
      const promptOffset = findLastPromptOffset(content, prompt, 0);
      if (promptOffset !== undefined) {
        return {
          path: candidate.path,
          offset: promptOffset
        };
      }
    }

    await new Promise((resolve) => setTimeout(resolve, 500));
  }

  return undefined;
}

export async function waitForPromptOffsetInFile(
  filePath: string,
  prompt: string,
  timeoutMs: number
): Promise<number | undefined> {
  const deadline = Date.now() + timeoutMs;

  while (Date.now() < deadline) {
    const fileStat = await stat(filePath);
    if (fileStat.size > 0) {
      const content = await readRange(filePath, 0, fileStat.size);
      const promptOffset = findLastPromptOffset(content, prompt, 0);
      if (promptOffset !== undefined) {
        return promptOffset;
      }
    }

    await new Promise((resolve) => setTimeout(resolve, 300));
  }

  return undefined;
}

export async function transcriptMatchesSession(
  filePath: string,
  cwd: string,
  sessionCreatedAtIso: string,
  codexSessionId?: string
): Promise<boolean> {
  try {
    const prefix = await readPrefix(filePath);
    const meta = parseSessionMeta(prefix);
    if (!meta) {
      return false;
    }

    if (codexSessionId) {
      return meta.id === codexSessionId;
    }

    if (!meta.cwd || meta.cwd !== cwd || !meta.timestamp) {
      return false;
    }

    const createdAtMs = Date.parse(sessionCreatedAtIso);
    const metaTimestampMs = Date.parse(meta.timestamp);
    if (!Number.isFinite(createdAtMs) || !Number.isFinite(metaTimestampMs)) {
      return true;
    }

    return Math.abs(metaTimestampMs - createdAtMs) <= 60_000;
  } catch {
    return false;
  }
}

export async function findSessionJsonlByMeta(
  rootDir: string,
  cwd: string,
  sessionCreatedAtIso: string
): Promise<string | undefined> {
  const files = await listSessionJsonlFiles(rootDir);
  const createdAtMs = Date.parse(sessionCreatedAtIso);
  const matches: Array<{ path: string; distanceMs: number }> = [];

  for (const filePath of files) {
    const prefix = await readPrefix(filePath);
    const meta = parseSessionMeta(prefix);
    if (!meta?.cwd || meta.cwd !== cwd || !meta.timestamp) {
      continue;
    }

    const metaTimestampMs = Date.parse(meta.timestamp);
    if (!Number.isFinite(metaTimestampMs) || !Number.isFinite(createdAtMs)) {
      matches.push({ path: filePath, distanceMs: 0 });
      continue;
    }

    const distanceMs = Math.abs(metaTimestampMs - createdAtMs);
    if (distanceMs <= 60_000) {
      matches.push({ path: filePath, distanceMs });
    }
  }

  matches.sort((left, right) => left.distanceMs - right.distanceMs);
  return matches[0]?.path;
}

export async function findSessionJsonlBySessionId(rootDir: string, sessionId: string): Promise<string | undefined> {
  const files = await listSessionJsonlFiles(rootDir);

  for (const filePath of files) {
    const prefix = await readPrefix(filePath);
    const meta = parseSessionMeta(prefix);
    if (meta?.id === sessionId) {
      return filePath;
    }
  }

  return undefined;
}

export async function resolveCodexSessionReference(
  rootDir: string,
  sessionRef: string
): Promise<ResolvedCodexSessionReference | undefined> {
  const directTranscriptFile = await findSessionJsonlBySessionId(rootDir, sessionRef);
  if (directTranscriptFile) {
    return {
      id: sessionRef,
      matchedBy: "id",
      transcriptFile: directTranscriptFile
    };
  }

  const sessionIndexFile = path.join(path.dirname(rootDir), "session_index.jsonl");
  let content: string;
  try {
    content = await readFile(sessionIndexFile, "utf8");
  } catch (error) {
    const err = error as NodeJS.ErrnoException;
    if (err.code === "ENOENT") {
      return undefined;
    }
    throw error;
  }

  let matchedEntry: SessionIndexEntry | undefined;
  let matchedUpdatedAtMs = Number.NEGATIVE_INFINITY;

  for (const line of content.split("\n")) {
    if (!line.trim()) {
      continue;
    }

    let entry: SessionIndexEntry;
    try {
      entry = JSON.parse(line) as SessionIndexEntry;
    } catch {
      continue;
    }

    if (entry.thread_name !== sessionRef || !entry.id) {
      continue;
    }

    const parsedUpdatedAtMs = Date.parse(entry.updated_at ?? "");
    const updatedAtMs = Number.isFinite(parsedUpdatedAtMs) ? parsedUpdatedAtMs : Number.NEGATIVE_INFINITY;
    if (!matchedEntry || updatedAtMs >= matchedUpdatedAtMs) {
      matchedEntry = entry;
      matchedUpdatedAtMs = updatedAtMs;
    }
  }

  if (!matchedEntry?.id) {
    return undefined;
  }

  const transcriptFile = await findSessionJsonlBySessionId(rootDir, matchedEntry.id);
  return {
    id: matchedEntry.id,
    matchedBy: "thread_name",
    threadName: matchedEntry.thread_name ?? sessionRef,
    ...(transcriptFile ? { transcriptFile } : {})
  };
}
