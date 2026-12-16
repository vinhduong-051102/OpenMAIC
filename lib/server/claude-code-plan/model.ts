/**
 * Claude Code plan models: each model call runs the signed-in Claude Code CLI
 * once (`claude -p`, streaming JSON), with its own tools, settings, MCP
 * servers and session files off, and turns its stream into AI SDK parts.
 */
import 'server-only';

import { randomUUID } from 'node:crypto';
import { rm, writeFile } from 'node:fs/promises';
import { join } from 'node:path';

import { APICallError, type LanguageModel, wrapLanguageModel } from 'ai';

import { generateViaStreamMiddleware } from '@/lib/ai/generate-via-stream';
import {
  CLAUDE_CODE_PLAN_PROVIDER_ID,
  type ClaudeCodePlanModel,
} from '@/lib/claude-code-plan/shared';
import en from '@/lib/i18n/locales/en-US.json';
import { createLogger } from '@/lib/logger';
import { ProviderActionRequiredError } from '@/lib/server/provider-action';

import {
  claudeCodeState,
  claudeCodeWorkingDirectory,
  forgetClaudeCodeState,
  spawnClaudeCode,
  type ClaudeCodeSpawn,
} from './cli';
import {
  buildClaudeCodeRequest,
  parseToolCalls,
  stripFence,
  type CallOptions,
  type StreamPart,
} from './prompt';

const log = createLogger('Claude Code Plan');

type V3Model = Extract<LanguageModel, { specificationVersion: 'v3' }>;
type StreamResult = Awaited<ReturnType<V3Model['doStream']>>;
type Usage = Extract<StreamPart, { type: 'finish' }>['usage'];
type FinishReason = Extract<StreamPart, { type: 'finish' }>['finishReason'];

const CALL_URL = 'claude-code://cli';
/** Above this, the system prompt goes in a private temporary file instead of an argument. */
const SYSTEM_ARGUMENT_LIMIT = 64 * 1024;
const DEFAULT_SYSTEM = 'You are a helpful assistant.';

// ── Models ───────────────────────────────────────────────────────────────────

/**
 * The models offered: the CLI's aliases, which follow the newest model of
 * each family the signed-in plan can use.
 */
export const CLAUDE_CODE_PLAN_MODELS: readonly ClaudeCodePlanModel[] = [
  { id: 'sonnet', name: 'Claude Sonnet (latest)', contextWindow: 200_000, vision: false },
  { id: 'opus', name: 'Claude Opus (latest)', contextWindow: 200_000, vision: false },
  { id: 'haiku', name: 'Claude Haiku (latest)', contextWindow: 200_000, vision: false },
];

function actionRequired(
  key: 'signedOut' | 'cliMissing' | 'usageLimit' | 'modelUnavailable',
  statusCode: number,
  reason: string,
): ProviderActionRequiredError {
  return new ProviderActionRequiredError(en.settings.claudeCodePlan[key], {
    statusCode,
    reason,
    messageKey: `settings.claudeCodePlan.${key}`,
  });
}

/** The CLI's state as a failure the owner can act on, or undefined when it is signed in. */
async function connectionProblem(refresh = false) {
  const state = await claudeCodeState({ refresh });
  if (state === 'cli-missing') return actionRequired('cliMissing', 503, 'cli-missing');
  if (state === 'signed-out') return actionRequired('signedOut', 401, 'signed-out');
  return undefined;
}

/** The models the CLI offers, once it is found and signed in. */
export async function listClaudeCodePlanModels({ refresh = false } = {}): Promise<
  ClaudeCodePlanModel[]
> {
  const problem = await connectionProblem(refresh);
  if (problem) throw problem;
  return [...CLAUDE_CODE_PLAN_MODELS];
}

/** A model the CLI offers, with its catalogue entry. */
export async function claudeCodePlanAccountModel(
  modelId: string,
): Promise<{ languageModel: LanguageModel; account: ClaudeCodePlanModel }> {
  const account = (await listClaudeCodePlanModels()).find((model) => model.id === modelId);
  if (!account) throw actionRequired('modelUnavailable', 400, 'model-unavailable');
  return { languageModel: claudeCodePlanLanguageModel(account.id), account };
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

/** A failed run, by what the CLI reported. Its own text is logged, not shown. */
function runFailure(details: { status?: number; text?: string; exitCode?: number | null }) {
  const text = details.text ?? '';
  if (details.status === 401 || /\/login|not logged in|invalid api key|oauth/i.test(text)) {
    forgetClaudeCodeState();
    const cause = actionRequired('signedOut', 401, 'signed-out');
    return callError(cause.message, { statusCode: 401, retryable: false, cause });
  }
  if (details.status === 429 || /usage limit|rate limit|limit reached/i.test(text)) {
    const cause = actionRequired('usageLimit', 429, 'usage-limit');
    return callError(cause.message, { statusCode: 429, retryable: false, cause });
  }
  if (/unrecognized_model|model.*(not found|not available|invalid)/i.test(text)) {
    const cause = actionRequired('modelUnavailable', 400, 'model-unavailable');
    return callError(cause.message, { statusCode: 400, retryable: false, cause });
  }
  log.warn(
    `Claude Code run failed (exit ${details.exitCode ?? 'n/a'}, status ${details.status ?? 'n/a'}): ${text.slice(0, 300)}`,
  );
  return callError(en.settings.claudeCodePlan.requestFailed, {
    statusCode: details.status ?? 502,
    retryable: details.status === undefined || details.status >= 500,
  });
}

// ── Stream ───────────────────────────────────────────────────────────────────

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null;
}

const num = (value: unknown) => (typeof value === 'number' ? value : undefined);

function usageFrom(raw: unknown): Usage {
  const usage = isRecord(raw) ? raw : {};
  const noCache = num(usage.input_tokens);
  const cacheRead = num(usage.cache_read_input_tokens);
  const cacheWrite = num(usage.cache_creation_input_tokens);
  const output = num(usage.output_tokens);
  const total =
    noCache === undefined && cacheRead === undefined && cacheWrite === undefined
      ? undefined
      : (noCache ?? 0) + (cacheRead ?? 0) + (cacheWrite ?? 0);
  return {
    inputTokens: { total, noCache, cacheRead, cacheWrite },
    outputTokens: { total: output, text: output, reasoning: undefined },
  };
}

function finishReason(stopReason: unknown, toolCalls: boolean): FinishReason {
  const raw = typeof stopReason === 'string' ? stopReason : undefined;
  if (toolCalls) return { unified: 'tool-calls', raw };
  if (raw === 'max_tokens') return { unified: 'length', raw };
  if (raw === 'refusal') return { unified: 'content-filter', raw };
  return { unified: 'stop', raw };
}

function cliArguments(modelId: string, system: { inline?: string; file?: string }): string[] {
  return [
    '-p',
    '--output-format',
    'stream-json',
    '--verbose',
    '--include-partial-messages',
    '--model',
    modelId,
    // OpenMAIC's tools are described in the prompt; the CLI's own stay off.
    '--tools',
    '',
    '--max-turns',
    '1',
    '--no-session-persistence',
    '--setting-sources',
    '',
    '--strict-mcp-config',
    '--disable-slash-commands',
    ...(system.file ? ['--system-prompt-file', system.file] : ['--system-prompt', system.inline!]),
  ];
}

/** Run the CLI for one call and stream its answer as AI SDK parts. */
export async function runClaudeCode(
  modelId: string,
  options: CallOptions,
  spawnCli: ClaudeCodeSpawn = spawnClaudeCode,
): Promise<StreamResult> {
  const request = buildClaudeCodeRequest(options);
  const systemText = request.system || DEFAULT_SYSTEM;
  let systemFile: string | undefined;
  if (Buffer.byteLength(systemText) > SYSTEM_ARGUMENT_LIMIT) {
    systemFile = join(claudeCodeWorkingDirectory(), `system-${randomUUID()}.txt`);
    await writeFile(systemFile, systemText, { mode: 0o600 });
  }
  const cleanup = () => {
    if (systemFile) void rm(systemFile, { force: true });
  };

  const toolNames = new Set(
    (options.tools ?? []).flatMap((tool) => (tool.type === 'function' ? [tool.name] : [])),
  );
  const jsonAnswer = options.responseFormat?.type === 'json';

  let child: ReturnType<ClaudeCodeSpawn> | undefined;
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
          usage: usageFrom(undefined),
        });
        close();
      };

      enqueue({ type: 'stream-start', warnings: request.warnings });

      let cli: ReturnType<ClaudeCodeSpawn>;
      try {
        cli = child = spawnCli(cliArguments(modelId, { inline: systemText, file: systemFile }));
      } catch (error) {
        fail(callError(en.settings.claudeCodePlan.cliMissing, { retryable: false, cause: error }));
        return;
      }

      const onAbort = () => cli.kill('SIGTERM');
      options.abortSignal?.addEventListener('abort', onAbort, { once: true });

      let text = '';
      let textOpen = false;
      let reasoningOpen = false;
      let streamedText = false;
      let stopReason: unknown;
      let usage: unknown;
      let finished = false;
      let stderr = '';

      const openText = () => {
        if (!textOpen) {
          textOpen = true;
          enqueue({ type: 'text-start', id: 'text-0' });
        }
      };
      const closeReasoning = () => {
        if (reasoningOpen) {
          reasoningOpen = false;
          enqueue({ type: 'reasoning-end', id: 'reasoning-0' });
        }
      };
      const emitText = (delta: string) => {
        if (!delta) return;
        if (request.buffered) {
          text += delta;
          return;
        }
        closeReasoning();
        openText();
        enqueue({ type: 'text-delta', id: 'text-0', delta });
      };

      const finish = () => {
        finished = true;
        closeReasoning();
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
          finishReason: finishReason(stopReason, calls.length > 0),
          usage: usageFrom(usage),
        });
        close();
      };

      const handle = (event: Record<string, unknown>) => {
        switch (event.type) {
          case 'stream_event': {
            const inner = isRecord(event.event) ? event.event : {};
            if (inner.type === 'message_start' && isRecord(inner.message)) {
              enqueue({
                type: 'response-metadata',
                ...(typeof inner.message.id === 'string' ? { id: inner.message.id } : {}),
                ...(typeof inner.message.model === 'string'
                  ? { modelId: inner.message.model }
                  : {}),
                timestamp: new Date(),
              });
            } else if (inner.type === 'content_block_delta' && isRecord(inner.delta)) {
              const delta = inner.delta;
              if (delta.type === 'text_delta' && typeof delta.text === 'string') {
                streamedText = true;
                emitText(delta.text);
              } else if (delta.type === 'thinking_delta' && typeof delta.thinking === 'string') {
                if (!reasoningOpen) {
                  reasoningOpen = true;
                  enqueue({ type: 'reasoning-start', id: 'reasoning-0' });
                }
                enqueue({ type: 'reasoning-delta', id: 'reasoning-0', delta: delta.thinking });
              }
            } else if (inner.type === 'message_delta') {
              if (isRecord(inner.delta)) stopReason = inner.delta.stop_reason ?? stopReason;
              if (inner.usage) usage = inner.usage;
            }
            return;
          }
          case 'result': {
            if (event.is_error === true || (event.subtype !== 'success' && event.subtype)) {
              fail(
                runFailure({
                  status: num(event.api_error_status),
                  text: typeof event.result === 'string' ? event.result : String(event.subtype),
                }),
              );
              return;
            }
            if (event.usage) usage = event.usage;
            stopReason = event.stop_reason ?? stopReason;
            // Without partial messages, the final text arrives here only.
            if (!streamedText && typeof event.result === 'string') emitText(event.result);
            finish();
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
        if (stderr.length < 8 * 1024) stderr += chunk;
      });
      cli.on('error', (error: NodeJS.ErrnoException) => {
        if (closed) return;
        fail(
          error.code === 'ENOENT'
            ? callError(en.settings.claudeCodePlan.cliMissing, {
                statusCode: 503,
                retryable: false,
                cause: actionRequired('cliMissing', 503, 'cli-missing'),
              })
            : runFailure({ text: error.message }),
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
        fail(runFailure({ text: stderr, exitCode }));
      });

      cli.stdin.on('error', () => {
        // The CLI exited before reading its input; `close` reports why.
      });
      cli.stdin.end(request.prompt);
    },
  });

  return { stream, request: { body: { model: modelId } }, response: { headers: {} } };
}

/** A Claude Code plan model, by CLI alias or full model id. */
export function claudeCodePlanLanguageModel(
  modelId: string,
  spawnCli: ClaudeCodeSpawn = spawnClaudeCode,
): LanguageModel {
  const model: V3Model = {
    specificationVersion: 'v3',
    provider: CLAUDE_CODE_PLAN_PROVIDER_ID,
    modelId,
    supportedUrls: {},
    // Generate calls are served from the stream (middleware below).
    doGenerate: () => Promise.reject(new Error('Claude Code plan models answer in streams.')),
    doStream: (options) => runClaudeCode(modelId, options, spawnCli),
  };
  return wrapLanguageModel({
    model,
    middleware: [generateViaStreamMiddleware()],
    providerId: CLAUDE_CODE_PLAN_PROVIDER_ID,
  });
}
