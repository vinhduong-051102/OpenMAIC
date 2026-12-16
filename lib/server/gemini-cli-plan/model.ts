/**
 * Gemini CLI plan models: each model call runs the Google-signed-in Gemini
 * CLI once (`gemini -p`, streaming JSON), with its own tools, MCP servers,
 * extensions and context files off, and turns its stream into AI SDK parts.
 *
 * The CLI takes no system prompt argument; the system prompt goes in a
 * private temporary file that replaces the CLI's own (`GEMINI_SYSTEM_MD`).
 * Tools are described in the prompt and parsed from the answer, as for the
 * Claude Code plan provider.
 */
import 'server-only';

import { randomUUID } from 'node:crypto';
import { rm, writeFile } from 'node:fs/promises';
import { join } from 'node:path';

import { APICallError, type LanguageModel, wrapLanguageModel } from 'ai';

import { generateViaStreamMiddleware } from '@/lib/ai/generate-via-stream';
import { GEMINI_CLI_PLAN_PROVIDER_ID, type GeminiCliPlanModel } from '@/lib/gemini-cli-plan/shared';
import en from '@/lib/i18n/locales/en-US.json';
import { createLogger } from '@/lib/logger';
import {
  buildClaudeCodeRequest,
  parseToolCalls,
  stripFence,
  type CallOptions,
  type StreamPart,
} from '@/lib/server/claude-code-plan/prompt';
import { ProviderActionRequiredError } from '@/lib/server/provider-action';

import {
  forgetGeminiCliState,
  geminiCliState,
  geminiCliWorkingDirectory,
  spawnGeminiCli,
  type GeminiCliSpawn,
} from './cli';

const log = createLogger('Gemini CLI Plan');

type V3Model = Extract<LanguageModel, { specificationVersion: 'v3' }>;
type StreamResult = Awaited<ReturnType<V3Model['doStream']>>;
type Usage = Extract<StreamPart, { type: 'finish' }>['usage'];
type FinishReason = Extract<StreamPart, { type: 'finish' }>['finishReason'];

const CALL_URL = 'gemini-cli://cli';
const LABEL = 'Gemini CLI plan';
const DEFAULT_SYSTEM = 'You are a helpful assistant.';

// ── Models ───────────────────────────────────────────────────────────────────

/** The models offered: the Gemini models the CLI serves to Google-signed-in accounts. */
export const GEMINI_CLI_PLAN_MODELS: readonly GeminiCliPlanModel[] = [
  { id: 'gemini-2.5-pro', name: 'Gemini 2.5 Pro', contextWindow: 1_048_576, vision: false },
  { id: 'gemini-2.5-flash', name: 'Gemini 2.5 Flash', contextWindow: 1_048_576, vision: false },
  {
    id: 'gemini-2.5-flash-lite',
    name: 'Gemini 2.5 Flash-Lite',
    contextWindow: 1_048_576,
    vision: false,
  },
];

type ActionKey =
  | 'signedOut'
  | 'cliMissing'
  | 'usageLimit'
  | 'modelUnavailable'
  | 'accountIneligible';

function actionRequired(key: ActionKey, statusCode: number, reason: string) {
  return new ProviderActionRequiredError(en.settings.geminiCliPlan[key], {
    statusCode,
    reason,
    messageKey: `settings.geminiCliPlan.${key}`,
  });
}

/** The CLI's state as a failure the owner can act on, or undefined when it is signed in. */
async function connectionProblem(refresh = false) {
  const state = await geminiCliState({ refresh });
  if (state === 'cli-missing') return actionRequired('cliMissing', 503, 'cli-missing');
  if (state === 'signed-out') return actionRequired('signedOut', 401, 'signed-out');
  return undefined;
}

/** The models the CLI offers, once it is found and signed in. */
export async function listGeminiCliPlanModels({ refresh = false } = {}): Promise<
  GeminiCliPlanModel[]
> {
  const problem = await connectionProblem(refresh);
  if (problem) throw problem;
  return [...GEMINI_CLI_PLAN_MODELS];
}

/** A model the CLI offers, with its catalogue entry. */
export async function geminiCliPlanAccountModel(
  modelId: string,
): Promise<{ languageModel: LanguageModel; account: GeminiCliPlanModel }> {
  const account = (await listGeminiCliPlanModels()).find((model) => model.id === modelId);
  if (!account) throw actionRequired('modelUnavailable', 400, 'model-unavailable');
  return { languageModel: geminiCliPlanLanguageModel(account.id), account };
}

// ── Failures ─────────────────────────────────────────────────────────────────

function callError(
  message: string,
  { statusCode, retryable, cause }: { statusCode?: number; retryable: boolean; cause?: unknown },
): APICallError {
  return new APICallError({
    message,
    url: CALL_URL,
    requestBodyValues: {},
    statusCode,
    isRetryable: retryable,
    cause,
  });
}

function failure(key: ActionKey, statusCode: number, reason: string) {
  const cause = actionRequired(key, statusCode, reason);
  return callError(cause.message, { statusCode, retryable: false, cause });
}

/** A failed run, by what the CLI reported. Its own text is logged, not shown. */
export function geminiRunFailure(details: { text?: string; exitCode?: number | null }) {
  const text = details.text ?? '';
  // Google refuses the CLI's requests for this account (free tier moved elsewhere, for example).
  if (/IneligibleTier|UNSUPPORTED_CLIENT|no longer supported|not eligible|ineligible/i.test(text))
    return failure('accountIneligible', 403, 'account-ineligible');
  if (
    /\b401\b|UNAUTHENTICATED|invalid_grant|re-?authenticate|sign in again|login required|auth method/i.test(
      text,
    )
  ) {
    forgetGeminiCliState();
    return failure('signedOut', 401, 'signed-out');
  }
  if (/\b429\b|RESOURCE_EXHAUSTED|exhausted|quota|rate limit|usage limit/i.test(text))
    return failure('usageLimit', 429, 'usage-limit');
  if (/\b404\b|model.*(not found|not available|not supported|invalid)|NOT_FOUND/i.test(text))
    return failure('modelUnavailable', 400, 'model-unavailable');
  log.warn(`Gemini CLI run failed (exit ${details.exitCode ?? 'n/a'}): ${text.slice(0, 300)}`);
  return callError(en.settings.geminiCliPlan.requestFailed, { statusCode: 502, retryable: true });
}

// ── Stream ───────────────────────────────────────────────────────────────────

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null;
}

const num = (value: unknown) => (typeof value === 'number' ? value : undefined);

/** Usage from the CLI's final `stats` (`input_tokens` includes cached ones). */
export function geminiUsage(raw: unknown): Usage {
  const stats = isRecord(raw) ? raw : {};
  const input = num(stats.input_tokens);
  const cacheRead = num(stats.cached);
  const output = num(stats.output_tokens);
  return {
    inputTokens: {
      total: input,
      noCache: input === undefined ? undefined : input - (cacheRead ?? 0),
      cacheRead,
      cacheWrite: undefined,
    },
    outputTokens: { total: output, text: output, reasoning: undefined },
  };
}

function finishReason(toolCalls: boolean): FinishReason {
  return toolCalls ? { unified: 'tool-calls', raw: undefined } : { unified: 'stop', raw: 'stop' };
}

export function geminiCliArguments(modelId: string): string[] {
  return [
    // Headless: the prompt is read from stdin; `-p ""` adds nothing to it.
    '-p',
    '',
    '--output-format',
    'stream-json',
    '--model',
    modelId,
    '--skip-trust',
    // No extensions or MCP servers; built-in tools, skills and hooks are off in the workspace settings.
    '--extensions',
    'none',
    '--allowed-mcp-server-names',
    'openmaic-no-mcp-servers',
  ];
}

/** Run the CLI for one call and stream its answer as AI SDK parts. */
export async function runGeminiCli(
  modelId: string,
  options: CallOptions,
  spawnCli: GeminiCliSpawn = spawnGeminiCli,
): Promise<StreamResult> {
  const request = buildClaudeCodeRequest(options, { label: LABEL });
  const systemFile = join(geminiCliWorkingDirectory(), `system-${randomUUID()}.md`);
  await writeFile(systemFile, request.system || DEFAULT_SYSTEM, { mode: 0o600 });
  let cleaned = false;
  const cleanup = () => {
    if (cleaned) return;
    cleaned = true;
    void rm(systemFile, { force: true });
  };

  const toolNames = new Set(
    (options.tools ?? []).flatMap((tool) => (tool.type === 'function' ? [tool.name] : [])),
  );
  const jsonAnswer = options.responseFormat?.type === 'json';

  let child: ReturnType<GeminiCliSpawn> | undefined;
  const stream = new ReadableStream<StreamPart>({
    cancel() {
      child?.kill('SIGTERM');
      cleanup();
    },
    start(controller) {
      let closed = false;
      const enqueue = (part: StreamPart) => {
        if (!closed) controller.enqueue(part);
      };
      const close = () => {
        if (closed) return;
        closed = true;
        cleanup();
        controller.close();
      };
      const fail = (error: unknown) => {
        enqueue({ type: 'error', error });
        enqueue({
          type: 'finish',
          finishReason: { unified: 'error', raw: undefined },
          usage: geminiUsage(undefined),
        });
        close();
      };

      enqueue({ type: 'stream-start', warnings: request.warnings });

      let cli: ReturnType<GeminiCliSpawn>;
      try {
        cli = child = spawnCli(geminiCliArguments(modelId), { systemPromptFile: systemFile });
      } catch (error) {
        fail(callError(en.settings.geminiCliPlan.cliMissing, { retryable: false, cause: error }));
        return;
      }

      const onAbort = () => cli.kill('SIGTERM');
      options.abortSignal?.addEventListener('abort', onAbort, { once: true });

      let text = '';
      let textOpen = false;
      let finished = false;
      let errorText = '';
      let stderr = '';

      const openText = () => {
        if (!textOpen) {
          textOpen = true;
          enqueue({ type: 'text-start', id: 'text-0' });
        }
      };
      const emitText = (delta: string) => {
        if (!delta) return;
        if (request.buffered) {
          text += delta;
          return;
        }
        openText();
        enqueue({ type: 'text-delta', id: 'text-0', delta });
      };

      const finish = (stats: unknown) => {
        finished = true;
        let calls: ReturnType<typeof parseToolCalls>['calls'] = [];
        if (request.buffered) {
          let answer = text;
          if (toolNames.size)
            ({ text: answer, calls } = parseToolCalls(answer, toolNames, randomUUID));
          if (jsonAnswer && !calls.length) answer = stripFence(answer);
          if (answer) {
            openText();
            enqueue({ type: 'text-delta', id: 'text-0', delta: answer });
          }
        }
        if (textOpen) enqueue({ type: 'text-end', id: 'text-0' });
        for (const call of calls) enqueue({ type: 'tool-call', ...call });
        enqueue({
          type: 'finish',
          finishReason: finishReason(calls.length > 0),
          usage: geminiUsage(stats),
        });
        close();
      };

      const handle = (event: Record<string, unknown>) => {
        switch (event.type) {
          case 'init':
            enqueue({
              type: 'response-metadata',
              ...(typeof event.session_id === 'string' ? { id: event.session_id } : {}),
              ...(typeof event.model === 'string' ? { modelId: event.model } : {}),
              timestamp: new Date(),
            });
            return;
          case 'message':
            if (event.role === 'assistant' && typeof event.content === 'string')
              emitText(event.content);
            return;
          case 'error':
            if (typeof event.message === 'string') errorText += `${event.message}\n`;
            return;
          case 'result': {
            if (event.status === 'error') {
              const error = isRecord(event.error) ? event.error : {};
              fail(
                geminiRunFailure({
                  text: [error.type, error.message, errorText, stderr]
                    .filter((part) => typeof part === 'string' && part)
                    .join('\n'),
                }),
              );
              return;
            }
            finish(event.stats);
            return;
          }
          default:
            return;
        }
      };

      let pending = '';
      cli.stdout.setEncoding('utf8');
      cli.stdout.on('data', (chunk: string) => {
        pending += chunk;
        let newline = pending.indexOf('\n');
        while (newline >= 0) {
          const line = pending.slice(0, newline).trim();
          pending = pending.slice(newline + 1);
          newline = pending.indexOf('\n');
          if (!line || closed) continue;
          try {
            const event: unknown = JSON.parse(line);
            if (isRecord(event)) handle(event);
          } catch {
            // Not a JSON event (a diagnostic line); ignored.
          }
        }
      });
      cli.stderr.setEncoding('utf8');
      cli.stderr.on('data', (chunk: string) => {
        if (stderr.length < 16 * 1024) stderr += chunk;
      });
      cli.on('error', (error: NodeJS.ErrnoException) => {
        if (closed) return;
        fail(
          error.code === 'ENOENT'
            ? failure('cliMissing', 503, 'cli-missing')
            : geminiRunFailure({ text: error.message }),
        );
      });
      cli.on('close', (exitCode) => {
        options.abortSignal?.removeEventListener('abort', onAbort);
        if (closed || finished) return;
        if (options.abortSignal?.aborted) {
          const reason: unknown = options.abortSignal.reason;
          fail(reason instanceof Error ? reason : new DOMException('Aborted', 'AbortError'));
          return;
        }
        fail(geminiRunFailure({ text: `${errorText}\n${stderr}`, exitCode }));
      });

      cli.stdin.on('error', () => {
        // The CLI exited before reading its input; `close` reports why.
      });
      cli.stdin.end(request.prompt);
    },
  });

  return { stream, request: { body: { model: modelId } }, response: { headers: {} } };
}

/** A Gemini CLI plan model, by Gemini model id. */
export function geminiCliPlanLanguageModel(
  modelId: string,
  spawnCli: GeminiCliSpawn = spawnGeminiCli,
): LanguageModel {
  const model: V3Model = {
    specificationVersion: 'v3',
    provider: GEMINI_CLI_PLAN_PROVIDER_ID,
    modelId,
    supportedUrls: {},
    // Generate calls are served from the stream (middleware below).
    doGenerate: () => Promise.reject(new Error('Gemini CLI plan models answer in streams.')),
    doStream: (options) => runGeminiCli(modelId, options, spawnCli),
  };
  return wrapLanguageModel({
    model,
    middleware: [generateViaStreamMiddleware()],
    providerId: GEMINI_CLI_PLAN_PROVIDER_ID,
  });
}
