import { randomBytes } from "node:crypto";
import * as fs from "node:fs/promises";
import path from "node:path";
import process from "node:process";

const MAX_COMMAND_ID_LENGTH = 128;
const MAX_STORE_BYTES = 5 * 1024 * 1024;
const SAFE_COMMAND_ID = /^[A-Za-z0-9._-]+$/;

export interface StoredCommandResult {
  action: string;
  fingerprint: string;
  ok: boolean;
  result?: unknown;
  error?: {
    code: string;
    message: string;
    retryable: boolean;
  };
  updatedAt: string;
}

export interface CommandResultStore {
  get(commandId: string): Promise<StoredCommandResult | undefined>;
  put(commandId: string, result: StoredCommandResult): Promise<void>;
}

interface StoreFile {
  version: 1;
  commands: Record<string, StoredCommandResult>;
}

function assertCommandId(commandId: string): void {
  if (
    typeof commandId !== "string" ||
    commandId.length === 0 ||
    commandId.length > MAX_COMMAND_ID_LENGTH ||
    !SAFE_COMMAND_ID.test(commandId)
  ) {
    throw new Error(
      `Invalid commandId: expected 1-${MAX_COMMAND_ID_LENGTH} characters from [A-Za-z0-9._-]`,
    );
  }
}

function cloneValue<T>(value: T): T {
  const structuredCloneFn = (
    globalThis as { structuredClone?: <U>(input: U) => U }
  ).structuredClone;
  if (structuredCloneFn) {
    return structuredCloneFn(value);
  }
  return JSON.parse(JSON.stringify(value)) as T;
}

function isPlainRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function emptyStoreFile(): StoreFile {
  return { version: 1, commands: {} };
}

function parseStoreFile(raw: string, filePath: string): StoreFile {
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    throw new Error(
      `Command result store at ${filePath} contains invalid JSON; refusing to reset or overwrite it.`,
    );
  }
  if (
    !isPlainRecord(parsed) ||
    parsed.version !== 1 ||
    !isPlainRecord(parsed.commands)
  ) {
    throw new Error(
      `Command result store at ${filePath} has an unsupported or malformed structure; refusing to overwrite it.`,
    );
  }
  return {
    version: 1,
    commands: parsed.commands as Record<string, StoredCommandResult>,
  };
}

export class MemoryCommandResultStore implements CommandResultStore {
  private readonly items = new Map<string, StoredCommandResult>();

  async get(commandId: string): Promise<StoredCommandResult | undefined> {
    assertCommandId(commandId);
    const entry = this.items.get(commandId);
    return entry === undefined ? undefined : cloneValue(entry);
  }

  async put(commandId: string, result: StoredCommandResult): Promise<void> {
    assertCommandId(commandId);
    this.items.set(commandId, cloneValue(result));
  }
}

export function createFileCommandStore(filePath: string): CommandResultStore {
  const resolvedPath = path.resolve(filePath);
  const directory = path.dirname(resolvedPath);
  const baseName = path.basename(resolvedPath);

  let state: StoreFile | undefined;
  let loading: Promise<StoreFile> | undefined;
  let queue: Promise<void> = Promise.resolve();

  async function readState(): Promise<StoreFile> {
    let fileStat;
    try {
      fileStat = await fs.stat(resolvedPath);
    } catch (error) {
      if ((error as { code?: string }).code === "ENOENT") {
        return emptyStoreFile();
      }
      throw error;
    }
    if (!fileStat.isFile()) {
      throw new Error(
        `Command result store at ${resolvedPath} is not a regular file.`,
      );
    }
    if (fileStat.size > MAX_STORE_BYTES) {
      throw new Error(
        `Command result store at ${resolvedPath} exceeds the ${MAX_STORE_BYTES}-byte limit.`,
      );
    }
    const raw = await fs.readFile(resolvedPath, "utf8");
    return parseStoreFile(raw, resolvedPath);
  }

  async function loadState(): Promise<StoreFile> {
    if (state) {
      return state;
    }
    if (!loading) {
      loading = readState()
        .then((loaded) => {
          state = loaded;
          return loaded;
        })
        .finally(() => {
          loading = undefined;
        });
    }
    return loading;
  }

  function enqueue(task: () => Promise<void>): Promise<void> {
    const next = queue.then(task, task);
    queue = next.catch(() => undefined);
    return next;
  }

  async function writeState(next: StoreFile): Promise<void> {
    const payload = JSON.stringify(next);
    if (Buffer.byteLength(payload, "utf8") > MAX_STORE_BYTES) {
      throw new Error(
        `Command result store payload exceeds the ${MAX_STORE_BYTES}-byte limit.`,
      );
    }

    await fs.mkdir(directory, { recursive: true, mode: 0o700 });
    await fs.chmod(directory, 0o700);

    const suffix = `${process.pid}.${randomBytes(8).toString("hex")}`;
    const tempPath = path.join(directory, `.${baseName}.${suffix}.tmp`);
    let renamed = false;
    try {
      await fs.writeFile(tempPath, payload, {
        encoding: "utf8",
        mode: 0o600,
        flag: "wx",
      });
      await fs.chmod(tempPath, 0o600);
      await fs.rename(tempPath, resolvedPath);
      renamed = true;
    } finally {
      if (!renamed) {
        await fs.unlink(tempPath).catch(() => undefined);
      }
    }
  }

  return {
    async get(commandId: string): Promise<StoredCommandResult | undefined> {
      assertCommandId(commandId);
      const current = await loadState();
      if (!Object.prototype.hasOwnProperty.call(current.commands, commandId)) {
        return undefined;
      }
      const entry = current.commands[commandId];
      return entry === undefined ? undefined : cloneValue(entry);
    },

    async put(commandId: string, result: StoredCommandResult): Promise<void> {
      assertCommandId(commandId);
      const snapshot = cloneValue(result);
      return enqueue(async () => {
        const current = await loadState();
        const next: StoreFile = {
          version: 1,
          commands: { ...current.commands, [commandId]: snapshot },
        };
        await writeState(next);
        state = next;
      });
    },
  };
}
