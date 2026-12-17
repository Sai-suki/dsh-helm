import { execFile } from 'node:child_process';
import { DshDriverError } from './driver.js';

export interface DshRunOptions {
  /** Optional text written to the child process stdin, then stdin is closed. */
  stdin?: string;
}

export interface DshCommandRunner {
  run(
    args: readonly string[],
    options?: DshRunOptions,
  ): Promise<{ stdout: string; stderr: string }>;
}

export interface DshProcessRunnerOptions {
  executable?: string;
  cwd?: string;
  timeoutMs?: number;
  maxBuffer?: number;
  env?: NodeJS.ProcessEnv;
}

const DEFAULT_EXECUTABLE = 'dsh';
const DEFAULT_TIMEOUT_MS = 15_000;
const DEFAULT_MAX_BUFFER = 2 * 1024 * 1024;

const INVALID_ARGUMENTS_MESSAGE = 'Invalid command arguments';
const UNAVAILABLE_MESSAGE = 'dsh process is unavailable';
const TIMEOUT_MESSAGE = 'dsh process timed out';
const UNSUPPORTED_MESSAGE = 'dsh command returned unsupported output';

function isStringArray(value: unknown): value is string[] {
  return (
    Array.isArray(value) &&
    value.every((item): item is string => typeof item === 'string')
  );
}

function validateArgs(args: unknown): asserts args is string[] {
  if (!isStringArray(args)) {
    throw new DshDriverError('DSH_UNSUPPORTED', INVALID_ARGUMENTS_MESSAGE);
  }
  if (args.some((arg) => arg.includes('\0'))) {
    throw new DshDriverError('DSH_UNSUPPORTED', INVALID_ARGUMENTS_MESSAGE);
  }
}

function validateOptions(options: unknown): DshRunOptions {
  if (options === undefined || options === null) return {};
  if (typeof options !== 'object' || Array.isArray(options)) {
    throw new DshDriverError('DSH_UNSUPPORTED', INVALID_ARGUMENTS_MESSAGE);
  }
  const stdin = (options as { stdin?: unknown }).stdin;
  if (stdin === undefined) return {};
  if (typeof stdin !== 'string') {
    throw new DshDriverError('DSH_UNSUPPORTED', INVALID_ARGUMENTS_MESSAGE);
  }
  return { stdin };
}

interface ExecFileFailure extends Error {
  code?: string | number | null;
  killed?: boolean;
  signal?: NodeJS.Signals | null;
}

function classifyFailure(error: ExecFileFailure): DshDriverError {
  const code = error.code;

  if (
    code === 'ETIMEDOUT' ||
    (error.killed === true && error.signal === 'SIGTERM')
  ) {
    return new DshDriverError('DSH_TIMEOUT', TIMEOUT_MESSAGE);
  }

  if (
    code === 'ENOENT' ||
    code === 'EACCES' ||
    code === 'ERR_CHILD_PROCESS_STDIO_MAXBUFFER' ||
    typeof code === 'number' ||
    (typeof code === 'string' && code.length > 0)
  ) {
    return new DshDriverError('DSH_UNAVAILABLE', UNAVAILABLE_MESSAGE);
  }

  if (error.killed === true) {
    return new DshDriverError('DSH_TIMEOUT', TIMEOUT_MESSAGE);
  }

  return new DshDriverError('DSH_UNAVAILABLE', UNAVAILABLE_MESSAGE);
}

export function createDshProcessRunner(
  options: DshProcessRunnerOptions = {},
): DshCommandRunner {
  const executable = options.executable ?? DEFAULT_EXECUTABLE;
  const timeoutMs = options.timeoutMs ?? DEFAULT_TIMEOUT_MS;
  const maxBuffer = options.maxBuffer ?? DEFAULT_MAX_BUFFER;

  return {
    run(
      args: readonly string[],
      runOptions?: DshRunOptions,
    ): Promise<{ stdout: string; stderr: string }> {
      let validatedArgs: string[];
      let validatedOptions: DshRunOptions;
      try {
        validateArgs(args);
        validatedArgs = args;
        validatedOptions = validateOptions(runOptions);
      } catch (error) {
        return Promise.reject(error);
      }

      return new Promise((resolve, reject) => {
        const child = execFile(
          executable,
          [...validatedArgs],
          {
            cwd: options.cwd,
            env: options.env,
            timeout: timeoutMs,
            maxBuffer,
            encoding: 'utf8',
            shell: false,
            windowsHide: true,
          },
          (error, stdout, stderr) => {
            if (error) {
              reject(classifyFailure(error as ExecFileFailure));
              return;
            }
            resolve({
              stdout: typeof stdout === 'string' ? stdout : String(stdout),
              stderr: typeof stderr === 'string' ? stderr : String(stderr),
            });
          },
        );

        const stdin = child.stdin;
        if (stdin === null || stdin === undefined) return;
        // Ignore EPIPE/ERR_STREAM_DESTROYED: the process may exit before
        // reading stdin and the exit callback reports the real outcome.
        stdin.on('error', () => undefined);
        if (validatedOptions.stdin !== undefined) {
          stdin.end(validatedOptions.stdin, 'utf8');
        } else {
          stdin.end();
        }
      });
    },
  };
}

export async function runJsonCommand(
  runner: DshCommandRunner,
  args: readonly string[],
  options?: DshRunOptions,
): Promise<unknown> {
  const { stdout } =
    options === undefined ? await runner.run(args) : await runner.run(args, options);
  const trimmed = stdout.trim();
  if (trimmed.length === 0) {
    throw new DshDriverError('DSH_UNSUPPORTED', UNSUPPORTED_MESSAGE);
  }
  try {
    return JSON.parse(trimmed) as unknown;
  } catch {
    throw new DshDriverError('DSH_UNSUPPORTED', UNSUPPORTED_MESSAGE);
  }
}
