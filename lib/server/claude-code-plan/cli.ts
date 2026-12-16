/**
 * The Claude Code CLI on this machine: how it is found, the environment it
 * runs with, and whether it is signed in.
 *
 * OpenMAIC never reads the CLI's stored sign-in (keychain or credentials
 * file). It runs the CLI, which signs its own requests. The environment the
 * CLI gets drops every variable that would make it use another credential
 * (an API key in OpenMAIC's own environment, for example), so the requests
 * use the sign-in the owner made with `claude` → `/login`.
 */
import 'server-only';

import { spawn, type ChildProcessWithoutNullStreams } from 'node:child_process';
import { mkdirSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import type { ClaudeCodePlanConnectionState } from '@/lib/claude-code-plan/shared';
import { createLogger } from '@/lib/logger';

const log = createLogger('Claude Code Plan');

/** Variables that would make the CLI use a credential other than its stored sign-in. */
const CREDENTIAL_OVERRIDES = [
  'ANTHROPIC_API_KEY',
  'ANTHROPIC_AUTH_TOKEN',
  'ANTHROPIC_BASE_URL',
  'ANTHROPIC_IDENTITY_TOKEN',
  'ANTHROPIC_IDENTITY_TOKEN_FILE',
  'CLAUDE_CODE_OAUTH_TOKEN',
  'CLAUDE_CODE_OAUTH_TOKEN_FILE_DESCRIPTOR',
  'CLAUDE_CODE_OAUTH_REFRESH_TOKEN',
  'CLAUDE_CODE_USE_BEDROCK',
  'CLAUDE_CODE_USE_VERTEX',
  'CLAUDE_CODE_USE_FOUNDRY',
  'CLAUDE_CODE_USE_GATEWAY',
  'CLAUDE_CODE_HOST_CREDS_FILE',
  'CLAUDE_CODE_HOST_AUTH_ENV_VAR',
  'CLAUDE_CODE_CUSTOM_OAUTH_URL',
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

/** The CLI to run: `OPENMAIC_CLAUDE_CODE_PATH`, else `claude` on the server's PATH. */
export function claudeCodeExecutable(): string {
  return process.env.OPENMAIC_CLAUDE_CODE_PATH?.trim() || 'claude';
}

/** The environment the CLI runs with: the server's, without other credentials. */
export function claudeCodeEnvironment(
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
  // No update checks or memory files from a request.
  env.DISABLE_AUTOUPDATER = '1';
  env.CLAUDE_CODE_DISABLE_AUTO_MEMORY = '1';
  return env;
}

let workingDirectory: string | undefined;

/**
 * An empty directory of OpenMAIC's own for the CLI to run in, so no project
 * instructions (CLAUDE.md) or settings of the server's checkout apply.
 */
export function claudeCodeWorkingDirectory(): string {
  if (!workingDirectory) {
    const dir = join(tmpdir(), 'openmaic-claude-code');
    mkdirSync(dir, { recursive: true, mode: 0o700 });
    workingDirectory = dir;
  }
  return workingDirectory;
}

/** Start the CLI with these arguments; tests replace it. */
export type ClaudeCodeSpawn = (args: string[]) => ChildProcessWithoutNullStreams;

export const spawnClaudeCode: ClaudeCodeSpawn = (args) =>
  spawn(claudeCodeExecutable(), args, {
    cwd: claudeCodeWorkingDirectory(),
    // Next.js types NODE_ENV as required; the copy keeps it when the server has it.
    env: claudeCodeEnvironment() as NodeJS.ProcessEnv,
    stdio: ['pipe', 'pipe', 'pipe'],
    windowsHide: true,
  });

const STATUS_TIMEOUT_MS = 15_000;
const STATUS_TTL_MS = 30_000;
let cached: { at: number; state: Promise<ClaudeCodePlanConnectionState> } | undefined;

/** Read `claude auth status`: only whether it is signed in, nothing about the account. */
export function readClaudeCodeState(
  run: ClaudeCodeSpawn = spawnClaudeCode,
): Promise<ClaudeCodePlanConnectionState> {
  return new Promise((resolve) => {
    let child: ChildProcessWithoutNullStreams;
    try {
      child = run(['auth', 'status']);
    } catch {
      resolve('cli-missing');
      return;
    }
    let out = '';
    let settled = false;
    const done = (state: ClaudeCodePlanConnectionState) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      resolve(state);
    };
    const timer = setTimeout(() => {
      child.kill('SIGKILL');
      done('cli-missing');
    }, STATUS_TIMEOUT_MS);
    child.stdout.setEncoding('utf8');
    child.stdout.on('data', (chunk: string) => {
      if (out.length < 64 * 1024) out += chunk;
    });
    child.stderr.resume();
    child.stdin.end();
    child.on('error', (error: NodeJS.ErrnoException) => {
      if (error.code !== 'ENOENT') log.warn('Claude Code status check failed:', error.code);
      done('cli-missing');
    });
    child.on('close', () => {
      try {
        const parsed: unknown = JSON.parse(out);
        const loggedIn =
          typeof parsed === 'object' && parsed !== null && 'loggedIn' in parsed
            ? (parsed as { loggedIn: unknown }).loggedIn === true
            : false;
        done(loggedIn ? 'connected' : 'signed-out');
      } catch {
        // An older CLI without JSON status, or no answer at all.
        done(out.trim() ? 'signed-out' : 'cli-missing');
      }
    });
  });
}

/** The CLI's state, shared by requests for a short while. */
export function claudeCodeState({ refresh = false } = {}): Promise<ClaudeCodePlanConnectionState> {
  if (!refresh && cached && Date.now() - cached.at < STATUS_TTL_MS) return cached.state;
  const state = readClaudeCodeState();
  cached = { at: Date.now(), state };
  return state;
}

/** Forget the cached state (after a request found the CLI signed out). */
export function forgetClaudeCodeState(): void {
  cached = undefined;
}
