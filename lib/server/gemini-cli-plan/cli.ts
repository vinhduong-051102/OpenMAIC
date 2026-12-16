/**
 * The Gemini CLI on this machine: how it is found, the environment and
 * settings it runs with, and whether it is signed in with Google.
 *
 * OpenMAIC never reads the CLI's stored sign-in (`oauth_creds.json`). It only
 * checks that the file exists and that the CLI's settings choose "Sign in
 * with Google", then runs the CLI, which signs its own requests. The
 * environment the CLI gets drops every variable that would make it use
 * another credential (an API key in OpenMAIC's own environment, for example).
 */
import 'server-only';

import { spawn, type ChildProcessWithoutNullStreams } from 'node:child_process';
import { mkdirSync, writeFileSync } from 'node:fs';
import { readFile, stat } from 'node:fs/promises';
import { homedir, tmpdir } from 'node:os';
import { join } from 'node:path';

import type { GeminiCliPlanConnectionState } from '@/lib/gemini-cli-plan/shared';
import { createLogger } from '@/lib/logger';

const log = createLogger('Gemini CLI Plan');

/** Variables that would make the CLI use a credential other than its Google sign-in. */
const CREDENTIAL_OVERRIDES = [
  'GEMINI_API_KEY',
  'GEMINI_API_KEY_AUTH_MECHANISM',
  'GOOGLE_API_KEY',
  'GOOGLE_APPLICATION_CREDENTIALS',
  'GOOGLE_CLOUD_ACCESS_TOKEN',
  'GOOGLE_GENAI_USE_VERTEXAI',
  'GOOGLE_GENAI_USE_GCA',
  'GOOGLE_GEMINI_BASE_URL',
  'GOOGLE_VERTEX_BASE_URL',
  'GEMINI_CLI_USE_COMPUTE_ADC',
  'GEMINI_DEFAULT_AUTH_TYPE',
  'CODE_ASSIST_ENDPOINT',
  'GEMINI_CLI_AUTH_OVERRIDE',
  // OpenMAIC sets this itself.
  'GEMINI_SYSTEM_MD',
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

/** The CLI's built-in tools, all turned off: OpenMAIC describes its own tools in the prompt. */
const BUILT_IN_TOOLS = [
  'glob',
  'grep_search',
  'list_directory',
  'read_file',
  'read_many_files',
  'run_shell_command',
  'write_file',
  'replace',
  'google_web_search',
  'web_fetch',
  'write_todos',
  'save_memory',
  'get_internal_docs',
  'activate_skill',
  'ask_user',
  'enter_plan_mode',
  'exit_plan_mode',
  'update_topic',
  'complete_task',
  'read_mcp_resource',
  'list_mcp_resources',
  'invoke_agent',
  'tracker_create_task',
  'tracker_update_task',
  'tracker_get_task',
  'tracker_list_tasks',
  'tracker_add_dependency',
  'tracker_visualize',
];

/** The CLI to run: `OPENMAIC_GEMINI_CLI_PATH`, else `gemini` on the server's PATH. */
export function geminiCliExecutable(): string {
  return process.env.OPENMAIC_GEMINI_CLI_PATH?.trim() || 'gemini';
}

/** Where the CLI keeps its settings and sign-in (`GEMINI_CLI_HOME`, else the home directory). */
export function geminiCliHome(source: NodeJS.ProcessEnv = process.env): string {
  return join(source.GEMINI_CLI_HOME?.trim() || homedir(), '.gemini');
}

let workingDirectory: string | undefined;

/**
 * An empty directory of OpenMAIC's own for the CLI to run in, so no project
 * instructions (GEMINI.md) or settings of the server's checkout apply. It
 * also holds the settings file that turns the CLI's own tools off.
 */
export function geminiCliWorkingDirectory(): string {
  if (!workingDirectory) {
    const dir = join(tmpdir(), 'openmaic-gemini-cli');
    mkdirSync(dir, { recursive: true, mode: 0o700 });
    workingDirectory = dir;
  }
  return workingDirectory;
}

/**
 * Workspace settings of OpenMAIC's working directory, which take precedence
 * over the owner's user settings: no built-in tools, MCP servers, skills,
 * hooks or context files in a request. (A `system` settings file would be
 * skipped: the CLI accepts it only in a root-owned directory.)
 */
export const GEMINI_CLI_REQUEST_SETTINGS = {
  tools: { exclude: BUILT_IN_TOOLS },
  mcp: { allowed: ['openmaic-no-mcp-servers'] },
  skills: { enabled: false },
  hooksConfig: { enabled: false },
  context: { fileName: 'OPENMAIC_NO_CONTEXT_FILE.md' },
};

let settingsWritten = false;

/** Write the workspace settings once per server start (`<working dir>/.gemini/settings.json`). */
function writeRequestSettings(): void {
  if (settingsWritten) return;
  const dir = join(geminiCliWorkingDirectory(), '.gemini');
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  writeFileSync(join(dir, 'settings.json'), JSON.stringify(GEMINI_CLI_REQUEST_SETTINGS, null, 2), {
    mode: 0o600,
  });
  settingsWritten = true;
}

/**
 * The environment the CLI runs with: the server's, without other
 * credentials, trusting its working directory (so its workspace settings
 * apply) and, when given, a system prompt file in place of the CLI's own.
 */
export function geminiCliEnvironment(
  { systemPromptFile }: { systemPromptFile?: string } = {},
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
  env.GEMINI_CLI_TRUST_WORKSPACE = 'true';
  env.GEMINI_CLI_NO_RELAUNCH = 'true';
  if (systemPromptFile) env.GEMINI_SYSTEM_MD = systemPromptFile;
  return env;
}

/** Start the CLI with these arguments and, for a model call, its system prompt file; tests replace it. */
export type GeminiCliSpawn = (
  args: string[],
  options?: { systemPromptFile?: string },
) => ChildProcessWithoutNullStreams;

export const spawnGeminiCli: GeminiCliSpawn = (args, options = {}) => {
  writeRequestSettings();
  return spawn(geminiCliExecutable(), args, {
    cwd: geminiCliWorkingDirectory(),
    // Next.js types NODE_ENV as required; the copy keeps it when the server has it.
    env: geminiCliEnvironment({ systemPromptFile: options.systemPromptFile }) as NodeJS.ProcessEnv,
    stdio: ['pipe', 'pipe', 'pipe'],
    windowsHide: true,
  });
};

const STATUS_TIMEOUT_MS = 15_000;
const STATUS_TTL_MS = 30_000;
let cached: { at: number; state: Promise<GeminiCliPlanConnectionState> } | undefined;

/** Whether `gemini --version` answers. */
function cliAnswers(run: GeminiCliSpawn): Promise<boolean> {
  return new Promise((resolve) => {
    let child: ChildProcessWithoutNullStreams;
    try {
      child = run(['--version']);
    } catch {
      resolve(false);
      return;
    }
    let out = '';
    let settled = false;
    const done = (answers: boolean) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      resolve(answers);
    };
    const timer = setTimeout(() => {
      child.kill('SIGKILL');
      done(false);
    }, STATUS_TIMEOUT_MS);
    child.stdout.setEncoding('utf8');
    child.stdout.on('data', (chunk: string) => {
      if (out.length < 4 * 1024) out += chunk;
    });
    child.stderr.resume();
    child.stdin.end();
    child.on('error', (error: NodeJS.ErrnoException) => {
      if (error.code !== 'ENOENT') log.warn('Gemini CLI status check failed:', error.code);
      done(false);
    });
    child.on('close', (code) => done(code === 0 && /\d+\.\d+/.test(out)));
  });
}

/**
 * Whether the CLI chose "Sign in with Google" and holds a sign-in: its
 * settings name the method, and the sign-in file exists. The file is never
 * opened.
 */
export async function geminiCliSignedIn(home = geminiCliHome()): Promise<boolean> {
  try {
    const settings = await readFile(join(home, 'settings.json'), 'utf8');
    const method = /"selectedType"\s*:\s*"([^"]+)"/.exec(settings)?.[1];
    if (method !== 'oauth-personal') return false;
    return (await stat(join(home, 'oauth_creds.json'))).isFile();
  } catch {
    return false;
  }
}

/** Read the CLI's state: only whether it answers and is signed in, nothing about the account. */
export async function readGeminiCliState(
  run: GeminiCliSpawn = spawnGeminiCli,
  home = geminiCliHome(),
): Promise<GeminiCliPlanConnectionState> {
  if (!(await cliAnswers(run))) return 'cli-missing';
  return (await geminiCliSignedIn(home)) ? 'connected' : 'signed-out';
}

/** The CLI's state, shared by requests for a short while. */
export function geminiCliState({ refresh = false } = {}): Promise<GeminiCliPlanConnectionState> {
  if (!refresh && cached && Date.now() - cached.at < STATUS_TTL_MS) return cached.state;
  const state = readGeminiCliState();
  cached = { at: Date.now(), state };
  return state;
}

/** Forget the cached state (after a request found the CLI signed out). */
export function forgetGeminiCliState(): void {
  cached = undefined;
}
