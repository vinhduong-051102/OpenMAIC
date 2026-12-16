/**
 * The Antigravity CLI (`agy`) on this machine: how it is started, the
 * environment it runs with, a minimal client for its Agent Client Protocol
 * server (`agy acp`, JSON-RPC over stdio), and whether it is signed in.
 *
 * OpenMAIC never reads the CLI's stored sign-in. It starts the CLI, which
 * signs its own requests, and learns whether it is signed in from whether a
 * session opens. The environment the CLI gets drops every variable that
 * would make it use another credential (an API key in OpenMAIC's own
 * environment, for example) and OpenMAIC's own secrets.
 *
 * The models come from the CLI too: opening a session answers with the
 * models it serves the signed-in account (`models.availableModels`).
 */
import 'server-only';

import { spawn, type ChildProcessWithoutNullStreams } from 'node:child_process';
import { mkdirSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import type {
  AntigravityPlanConnectionState,
  AntigravityPlanModel,
} from '@/lib/antigravity-plan/shared';
import { createLogger } from '@/lib/logger';

const log = createLogger('Antigravity Plan');

/** Variables that would make the CLI use a credential other than its Google sign-in. */
const CREDENTIAL_OVERRIDES = [
  'GEMINI_API_KEY',
  'GOOGLE_API_KEY',
  'GOOGLE_APPLICATION_CREDENTIALS',
  'GOOGLE_CLOUD_ACCESS_TOKEN',
  'GOOGLE_GENAI_USE_VERTEXAI',
  'GOOGLE_GENAI_USE_GCA',
  'GOOGLE_GEMINI_BASE_URL',
  'GOOGLE_VERTEX_BASE_URL',
  'GEMINI_DEFAULT_AUTH_TYPE',
  'CODE_ASSIST_ENDPOINT',
];

/** OpenMAIC's own settings that the CLI has no use for. */
const OPENMAIC_PREFIXES = [
  'OPENMAIC_',
  'DATABASE_',
  'ACCESS_CODE',
  'OWNER_',
  'NEXT_',
  'NODE_OPTIONS',
];

/**
 * The agent's own tools, declared off for OpenMAIC's sessions: OpenMAIC
 * describes its own tools in the prompt. The CLI may still offer some of
 * them, so every permission request is refused as well (see below).
 */
export const ANTIGRAVITY_DISABLED_TOOLS = [
  'read_file',
  'write_file',
  'edit_file',
  'run_command',
  'search_web',
  'manage_task',
  'update_steps',
  'send_message',
  'schedule',
  'run_workflow',
  'invoke_subagent',
  'define_subagent',
  'manage_subagents',
  'swarm',
  'ask_question',
];

/** The CLI to run: `OPENMAIC_ANTIGRAVITY_CLI_PATH`, else `agy` on the server's PATH. */
export function antigravityExecutable(): string {
  return process.env.OPENMAIC_ANTIGRAVITY_CLI_PATH?.trim() || 'agy';
}

let workingDirectory: string | undefined;

/**
 * An empty directory of OpenMAIC's own for the CLI's sessions, so no project
 * files or instructions of the server's checkout are in its workspace.
 */
export function antigravityWorkingDirectory(): string {
  if (!workingDirectory) {
    const dir = join(tmpdir(), 'openmaic-antigravity');
    mkdirSync(dir, { recursive: true, mode: 0o700 });
    workingDirectory = dir;
  }
  return workingDirectory;
}

/** The environment the CLI runs with: the server's, without other credentials or OpenMAIC's secrets. */
export function antigravityEnvironment(
  source: NodeJS.ProcessEnv = process.env,
): Record<string, string> {
  const env: Record<string, string> = {};
  for (const [key, value] of Object.entries(source)) {
    if (value === undefined) continue;
    if (CREDENTIAL_OVERRIDES.includes(key)) continue;
    if (OPENMAIC_PREFIXES.some((prefix) => key.startsWith(prefix))) continue;
    if (/(_API_KEY|_SECRET|_TOKEN)$/.test(key)) continue;
    env[key] = value;
  }
  // A request must not update the CLI under the running server.
  env.AGY_CLI_DISABLE_AUTO_UPDATE = 'true';
  return env;
}

/** Start the CLI with these arguments; tests replace it. */
export type AntigravitySpawn = (args: string[]) => ChildProcessWithoutNullStreams;

export const spawnAntigravity: AntigravitySpawn = (args) =>
  spawn(antigravityExecutable(), args, {
    cwd: antigravityWorkingDirectory(),
    // Next.js types NODE_ENV as required; the copy keeps it when the server has it.
    env: antigravityEnvironment() as NodeJS.ProcessEnv,
    stdio: ['pipe', 'pipe', 'pipe'],
    windowsHide: true,
  });

// ── ACP client ───────────────────────────────────────────────────────────────

/** An error answer of the ACP server. */
export class AcpError extends Error {
  constructor(
    message: string,
    readonly code: number,
    readonly data?: unknown,
  ) {
    super(message);
    this.name = 'AcpError';
  }
}

/** The CLI could not be started (`ENOENT`: not installed) or stopped before answering. */
export class AcpExitError extends Error {
  constructor(
    message: string,
    readonly code?: string,
    readonly stderr = '',
  ) {
    super(message);
    this.name = 'AcpExitError';
  }
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null;
}

type Pending = { resolve: (value: unknown) => void; reject: (error: Error) => void };

/**
 * One `agy acp` process: requests out, answers and session updates in. The
 * client offers no file system or terminal, and refuses every permission
 * request, so the agent cannot act on this machine through its own tools.
 */
export class AcpConnection {
  private readonly child: ChildProcessWithoutNullStreams;
  private readonly pending = new Map<number, Pending>();
  private nextId = 0;
  private buffer = '';
  private closed = false;
  private exitError: AcpExitError | undefined;
  stderr = '';

  constructor(
    run: AntigravitySpawn,
    private readonly onUpdate: (update: Record<string, unknown>) => void = () => {},
  ) {
    this.child = run(['acp']);
    this.child.stdout.setEncoding('utf8');
    this.child.stdout.on('data', (chunk: string) => this.read(chunk));
    this.child.stderr.setEncoding('utf8');
    this.child.stderr.on('data', (chunk: string) => {
      if (this.stderr.length < 16 * 1024) this.stderr += chunk;
    });
    this.child.stdin.on('error', () => {
      // The CLI exited; `close` reports why.
    });
    this.child.on('error', (error: NodeJS.ErrnoException) =>
      this.end(new AcpExitError(error.message, error.code)),
    );
    this.child.on('close', (code) =>
      this.end(new AcpExitError(`Antigravity CLI exited (code ${code ?? 'n/a'})`, undefined)),
    );
  }

  private end(error: AcpExitError) {
    if (this.closed) return;
    this.closed = true;
    this.exitError = new AcpExitError(error.message, error.code, this.stderr);
    for (const { reject } of this.pending.values()) reject(this.exitError);
    this.pending.clear();
  }

  private write(message: Record<string, unknown>) {
    if (this.closed) return;
    this.child.stdin.write(`${JSON.stringify({ jsonrpc: '2.0', ...message })}\n`);
  }

  private read(chunk: string) {
    this.buffer += chunk;
    let newline = this.buffer.indexOf('\n');
    while (newline >= 0) {
      const line = this.buffer.slice(0, newline).trim();
      this.buffer = this.buffer.slice(newline + 1);
      newline = this.buffer.indexOf('\n');
      if (!line) continue;
      let message: unknown;
      try {
        message = JSON.parse(line);
      } catch {
        continue; // Not a protocol message (a diagnostic line).
      }
      if (isRecord(message)) this.handle(message);
    }
  }

  private handle(message: Record<string, unknown>) {
    const { id, method } = message;
    if (typeof method === 'string') {
      if (id !== undefined && id !== null) this.answerRequest(id, method);
      else if (method === 'session/update' && isRecord(message.params)) {
        const update = message.params.update;
        if (isRecord(update)) this.onUpdate(update);
      }
      return;
    }
    if (typeof id !== 'number') return;
    const pending = this.pending.get(id);
    if (!pending) return;
    this.pending.delete(id);
    if (isRecord(message.error)) {
      const { code, message: text, data } = message.error;
      pending.reject(
        new AcpError(
          typeof text === 'string' ? text : 'ACP request failed',
          typeof code === 'number' ? code : 0,
          data,
        ),
      );
    } else pending.resolve(message.result);
  }

  /** The agent's requests to the client: permissions are refused, nothing else is offered. */
  private answerRequest(id: unknown, method: string) {
    if (method === 'session/request_permission') {
      this.write({ id, result: { outcome: { outcome: 'cancelled' } } });
      return;
    }
    this.write({ id, error: { code: -32601, message: `Method not offered: ${method}` } });
  }

  /** Send a request; it fails after `timeoutMs` when given. */
  request<T = unknown>(method: string, params: unknown, timeoutMs?: number): Promise<T> {
    if (this.closed) return Promise.reject(this.exitError ?? new AcpExitError('closed'));
    const id = ++this.nextId;
    return new Promise<T>((resolve, reject) => {
      const timer =
        timeoutMs === undefined
          ? undefined
          : setTimeout(() => {
              this.pending.delete(id);
              reject(new AcpExitError(`Antigravity CLI did not answer ${method} in time`));
            }, timeoutMs);
      this.pending.set(id, {
        resolve: (value) => {
          clearTimeout(timer);
          resolve(value as T);
        },
        reject: (error) => {
          clearTimeout(timer);
          reject(error);
        },
      });
      this.write({ id, method, params });
    });
  }

  /** Send a notification (no answer). */
  notify(method: string, params: unknown) {
    this.write({ method, params });
  }

  /** Stop the CLI. */
  close() {
    if (!this.closed) this.child.kill('SIGTERM');
  }
}

const HANDSHAKE_TIMEOUT_MS = 60_000;

export interface AntigravitySession {
  connection: AcpConnection;
  sessionId: string;
  models: AntigravityPlanModel[];
  closeable: boolean;
}

/** The models of a `session/new` answer (`models.availableModels`). */
export function sessionModels(result: unknown): AntigravityPlanModel[] {
  const models = isRecord(result) && isRecord(result.models) ? result.models : {};
  const available = Array.isArray(models.availableModels) ? models.availableModels : [];
  return available.flatMap((model) =>
    isRecord(model) && typeof model.modelId === 'string' && model.modelId
      ? [
          {
            id: model.modelId,
            name: typeof model.name === 'string' && model.name ? model.name : model.modelId,
            vision: false,
          },
        ]
      : [],
  );
}

/**
 * Start the CLI and open a session in OpenMAIC's empty working directory,
 * with no MCP servers, the agent's own tools declared off, and the system
 * prompt (when given) added to the agent's.
 */
export async function openAntigravitySession(
  run: AntigravitySpawn,
  {
    systemPrompt,
    onUpdate,
  }: { systemPrompt?: string; onUpdate?: (update: Record<string, unknown>) => void } = {},
): Promise<AntigravitySession> {
  const connection = new AcpConnection(run, onUpdate);
  try {
    const init = await connection.request<Record<string, unknown>>(
      'initialize',
      {
        protocolVersion: 1,
        clientCapabilities: { fs: { readTextFile: false, writeTextFile: false }, terminal: false },
      },
      HANDSHAKE_TIMEOUT_MS,
    );
    const capabilities = isRecord(init?.agentCapabilities) ? init.agentCapabilities : {};
    const sessionCapabilities = isRecord(capabilities.sessionCapabilities)
      ? capabilities.sessionCapabilities
      : {};
    const result = await connection.request<Record<string, unknown>>(
      'session/new',
      {
        cwd: antigravityWorkingDirectory(),
        mcpServers: [],
        _meta: {
          antigravity: {
            disabledTools: ANTIGRAVITY_DISABLED_TOOLS,
            ...(systemPrompt ? { systemPrompt: { append: systemPrompt } } : {}),
          },
        },
      },
      HANDSHAKE_TIMEOUT_MS,
    );
    const sessionId = typeof result?.sessionId === 'string' ? result.sessionId : '';
    if (!sessionId) throw new AcpError('The Antigravity CLI opened no session', 0);
    return {
      connection,
      sessionId,
      models: sessionModels(result),
      closeable: 'close' in sessionCapabilities,
    };
  } catch (error) {
    connection.close();
    throw error;
  }
}

/** Close the session (when the CLI can) and stop the CLI. */
export async function closeAntigravitySession(session: AntigravitySession): Promise<void> {
  try {
    if (session.closeable)
      await session.connection.request('session/close', { sessionId: session.sessionId }, 5_000);
  } catch {
    // Best effort: the process stops anyway.
  } finally {
    session.connection.close();
  }
}

/** Whether an error says the CLI is not signed in. */
export function isSignInError(error: unknown): boolean {
  if (error instanceof AcpError) {
    if (error.code === -32000) return true;
    return /auth(entication|orization)? required|not (signed|logged) in|sign in|log ?in|UNAUTHENTICATED|invalid_grant/i.test(
      `${error.message} ${JSON.stringify(error.data ?? '')}`,
    );
  }
  return false;
}

// ── State ────────────────────────────────────────────────────────────────────

export interface AntigravityState {
  state: AntigravityPlanConnectionState;
  models: AntigravityPlanModel[];
}

/** Open a session and close it again: the CLI's state and the models it offers. */
export async function readAntigravityState(
  run: AntigravitySpawn = spawnAntigravity,
): Promise<AntigravityState> {
  try {
    const session = await openAntigravitySession(run);
    await closeAntigravitySession(session);
    return { state: 'connected', models: session.models };
  } catch (error) {
    if (isSignInError(error)) return { state: 'signed-out', models: [] };
    if (!(error instanceof AcpExitError && error.code === 'ENOENT'))
      log.warn(
        'Antigravity CLI status check failed:',
        error instanceof Error ? error.message : error,
      );
    return { state: 'cli-missing', models: [] };
  }
}

const STATE_TTL_MS = 60_000;
let cached: { at: number; state: Promise<AntigravityState> } | undefined;

/** The CLI's state and models, shared by requests for a short while. */
export function antigravityState({ refresh = false } = {}): Promise<AntigravityState> {
  if (!refresh && cached && Date.now() - cached.at < STATE_TTL_MS) return cached.state;
  const state = readAntigravityState();
  cached = { at: Date.now(), state };
  return state;
}

/** Forget the cached state (after a request found the CLI signed out). */
export function forgetAntigravityState(): void {
  cached = undefined;
}
