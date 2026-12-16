/**
 * Gemini (Antigravity sign-in) models: each model call opens one session of
 * the Google-signed-in Antigravity CLI (`agy acp`), sends the conversation
 * as one prompt, and turns the agent's streamed answer into AI SDK parts.
 *
 * The system prompt is added to the agent's own (`systemPrompt.append`), the
 * agent's tools are declared off and every permission request is refused.
 * OpenMAIC's tools are described in the prompt and parsed from the answer,
 * as for the Claude Code plan provider. The models are the ones the CLI
 * offers the account when a session opens; none are listed here.
 */
import 'server-only';

import { randomUUID } from 'node:crypto';

import { APICallError, type LanguageModel, wrapLanguageModel } from 'ai';

import {
  ANTIGRAVITY_PLAN_PROVIDER_ID,
  type AntigravityPlanModel,
} from '@/lib/antigravity-plan/shared';
import { generateViaStreamMiddleware } from '@/lib/ai/generate-via-stream';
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
  AcpError,
  AcpExitError,
  antigravityState,
  closeAntigravitySession,
  forgetAntigravityState,
  isSignInError,
  openAntigravitySession,
  spawnAntigravity,
  type AntigravitySession,
  type AntigravitySpawn,
} from './cli';

const log = createLogger('Antigravity Plan');

type V3Model = Extract<LanguageModel, { specificationVersion: 'v3' }>;
type StreamResult = Awaited<ReturnType<V3Model['doStream']>>;
type Usage = Extract<StreamPart, { type: 'finish' }>['usage'];
type FinishReason = Extract<StreamPart, { type: 'finish' }>['finishReason'];

const CALL_URL = 'antigravity-acp://cli';
const LABEL = 'Antigravity plan';

// ── Models ───────────────────────────────────────────────────────────────────

type ActionKey =
  | 'signedOut'
  | 'cliMissing'
  | 'usageLimit'
  | 'modelUnavailable'
  | 'accountIneligible'
  | 'verificationRequired'
  | 'noModels';

function actionRequired(key: ActionKey, statusCode: number, reason: string) {
  return new ProviderActionRequiredError(en.settings.antigravityPlan[key], {
    statusCode,
    reason,
    messageKey: `settings.antigravityPlan.${key}`,
  });
}

/** The models the signed-in CLI offers, read from it (cached for a short while). */
export async function listAntigravityPlanModels({ refresh = false } = {}): Promise<
  AntigravityPlanModel[]
> {
  const { state, models } = await antigravityState({ refresh });
  if (state === 'cli-missing') throw actionRequired('cliMissing', 503, 'cli-missing');
  if (state === 'signed-out') throw actionRequired('signedOut', 401, 'signed-out');
  if (!models.length) {
    forgetAntigravityState();
    throw actionRequired('noModels', 502, 'no-models');
  }
  return models;
}

/** A model the CLI offers, with its catalogue entry. */
export async function antigravityPlanAccountModel(
  modelId: string,
): Promise<{ languageModel: LanguageModel; account: AntigravityPlanModel }> {
  const account = (await listAntigravityPlanModels()).find((model) => model.id === modelId);
  if (!account) throw actionRequired('modelUnavailable', 400, 'model-unavailable');
  return { languageModel: antigravityPlanLanguageModel(account.id), account };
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

/**
 * A failed turn, by what the CLI reported (an error answer, or a warning it
 * answered with in place of the model's answer). Its text is logged, not shown.
 */
export function antigravityRunFailure(details: { text?: string; signIn?: boolean }) {
  const text = details.text ?? '';
  if (text) log.warn(`Antigravity turn failed: ${text.slice(0, 300)}`);
  if (/Verification required|verify your account|VALIDATION_REQUIRED/i.test(text))
    return failure('verificationRequired', 403, 'verification-required');
  if (
    details.signIn ||
    /\b401\b|UNAUTHENTICATED|invalid_grant|auth(entication)? required|not (signed|logged) in|sign in again/i.test(
      text,
    )
  ) {
    forgetAntigravityState();
    return failure('signedOut', 401, 'signed-out');
  }
  if (
    /location is not supported|license|not eligible|ineligible|no longer supported|UNSUPPORTED_CLIENT/i.test(
      text,
    )
  )
    return failure('accountIneligible', 403, 'account-ineligible');
  if (
    /quota|usage limit|RESOURCE_EXHAUSTED|\b429\b|exhausted|rate[ _-]?limit|too many requests|capacity/i.test(
      text,
    )
  )
    return failure('usageLimit', 429, 'usage-limit');
  if (
    /unknown model|model\b.{0,60}\b(not found|not supported|does not exist|unavailable)|NOT_FOUND|\b404\b/i.test(
      text,
    )
  )
    return failure('modelUnavailable', 400, 'model-unavailable');
  return callError(en.settings.antigravityPlan.requestFailed, { statusCode: 502, retryable: true });
}

/** The CLI answers some failures as text starting with a warning sign instead of an error. */
const WARNING_ANSWER = /^\s*(?:⚠️?|Agent execution (?:error|terminated))/u;

// ── Stream ───────────────────────────────────────────────────────────────────

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null;
}

const num = (value: unknown) => (typeof value === 'number' ? value : undefined);

/** Usage from the turn's usage (`inputTokens` excludes cached ones). */
export function antigravityUsage(raw: unknown): Usage {
  const usage = isRecord(raw) ? raw : {};
  const noCache = num(usage.inputTokens);
  const cacheRead = num(usage.cachedReadTokens);
  const cacheWrite = num(usage.cachedWriteTokens);
  const output = num(usage.outputTokens);
  const reasoning = num(usage.thoughtTokens);
  const input = noCache === undefined ? undefined : noCache + (cacheRead ?? 0) + (cacheWrite ?? 0);
  return {
    inputTokens: { total: input, noCache, cacheRead, cacheWrite },
    outputTokens: {
      total: output,
      text: output === undefined ? undefined : output - (reasoning ?? 0),
      reasoning,
    },
  };
}

function finishReason(stopReason: unknown, toolCalls: boolean): FinishReason {
  if (toolCalls) return { unified: 'tool-calls', raw: undefined };
  const raw = typeof stopReason === 'string' ? stopReason : undefined;
  if (raw === 'max_tokens' || raw === 'max_turn_requests') return { unified: 'length', raw };
  return { unified: 'stop', raw };
}

/** Run one session for one call and stream its answer as AI SDK parts. */
export async function runAntigravity(
  modelId: string,
  options: CallOptions,
  run: AntigravitySpawn = spawnAntigravity,
): Promise<StreamResult> {
  const request = buildClaudeCodeRequest(options, { label: LABEL });
  const toolNames = new Set(
    (options.tools ?? []).flatMap((tool) => (tool.type === 'function' ? [tool.name] : [])),
  );
  const jsonAnswer = options.responseFormat?.type === 'json';

  let session: AntigravitySession | undefined;
  let stopped = false;
  /** End the session; `cancel` first stops a turn still running. */
  const stop = (cancel: boolean) => {
    if (stopped) return;
    stopped = true;
    if (session) {
      if (cancel) session.connection.notify('session/cancel', { sessionId: session.sessionId });
      void closeAntigravitySession(session);
    }
  };

  const stream = new ReadableStream<StreamPart>({
    cancel: () => stop(true),
    async start(controller) {
      let closed = false;
      const enqueue = (part: StreamPart) => {
        if (!closed) controller.enqueue(part);
      };
      const close = () => {
        if (closed) return;
        closed = true;
        controller.close();
      };
      const fail = (error: unknown) => {
        enqueue({ type: 'error', error });
        enqueue({
          type: 'finish',
          finishReason: { unified: 'error', raw: undefined },
          usage: antigravityUsage(undefined),
        });
        close();
      };

      enqueue({ type: 'stream-start', warnings: request.warnings });

      let text = '';
      let textOpen = false;
      // The start of the answer is held until it is clear it is not a warning answer.
      let held = '';
      let warning: boolean | undefined;
      let turnUsage: unknown;

      const openText = () => {
        if (!textOpen) {
          textOpen = true;
          enqueue({ type: 'text-start', id: 'text-0' });
        }
      };
      const emitText = (delta: string) => {
        if (!delta) return;
        if (warning === undefined) {
          held += delta;
          if (!held.trim()) return;
          warning = WARNING_ANSWER.test(held);
          delta = held;
          held = '';
        }
        text += delta;
        if (warning || request.buffered) return;
        openText();
        enqueue({ type: 'text-delta', id: 'text-0', delta });
      };

      const onUpdate = (update: Record<string, unknown>) => {
        if (closed) return;
        switch (update.sessionUpdate) {
          case 'agent_message_chunk': {
            const content = isRecord(update.content) ? update.content : {};
            if (content.type === 'text' && typeof content.text === 'string') emitText(content.text);
            return;
          }
          case 'usage_update': {
            const meta = isRecord(update._meta) ? update._meta : {};
            const antigravity = isRecord(meta.antigravity) ? meta.antigravity : {};
            if (isRecord(antigravity.turnUsage)) turnUsage = antigravity.turnUsage;
            return;
          }
          default:
            // Thoughts, plans and the agent's own tool calls (refused) are not part of the answer.
            return;
        }
      };

      const onAbort = () => stop(true);
      options.abortSignal?.addEventListener('abort', onAbort, { once: true });

      try {
        session = await openAntigravitySession(run, {
          systemPrompt: request.system || undefined,
          onUpdate,
        });
        if (stopped) {
          void closeAntigravitySession(session);
          throw new DOMException('Aborted', 'AbortError');
        }
        enqueue({
          type: 'response-metadata',
          id: session.sessionId,
          modelId,
          timestamp: new Date(),
        });
        await session.connection.request('session/set_model', {
          sessionId: session.sessionId,
          modelId,
        });
        const result = await session.connection.request<Record<string, unknown>>('session/prompt', {
          sessionId: session.sessionId,
          prompt: [{ type: 'text', text: request.prompt }],
        });
        if (options.abortSignal?.aborted || result?.stopReason === 'cancelled') {
          const reason: unknown = options.abortSignal?.reason;
          throw reason instanceof Error ? reason : new DOMException('Aborted', 'AbortError');
        }
        if (warning) {
          fail(antigravityRunFailure({ text }));
          return;
        }
        if (result?.stopReason === 'refusal') {
          fail(antigravityRunFailure({ text: `refusal ${text}` }));
          return;
        }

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
          finishReason: finishReason(result?.stopReason, calls.length > 0),
          usage: antigravityUsage(isRecord(result?.usage) ? result.usage : turnUsage),
        });
        close();
      } catch (error) {
        if (closed) return;
        if (error instanceof DOMException && error.name === 'AbortError') fail(error);
        else if (error instanceof Error && options.abortSignal?.aborted) fail(error);
        else if (error instanceof AcpExitError && error.code === 'ENOENT')
          fail(failure('cliMissing', 503, 'cli-missing'));
        else if (error instanceof AcpError)
          fail(
            antigravityRunFailure({
              text: `${error.message} ${JSON.stringify(error.data ?? '')}`,
              signIn: isSignInError(error),
            }),
          );
        else
          fail(
            antigravityRunFailure({
              text: error instanceof AcpExitError ? `${error.message}\n${error.stderr}` : '',
            }),
          );
      } finally {
        options.abortSignal?.removeEventListener('abort', onAbort);
        stop(false);
      }
    },
  });

  return { stream, request: { body: { model: modelId } }, response: { headers: {} } };
}

/** A Gemini (Antigravity sign-in) model, by the CLI's model id. */
export function antigravityPlanLanguageModel(
  modelId: string,
  run: AntigravitySpawn = spawnAntigravity,
): LanguageModel {
  const model: V3Model = {
    specificationVersion: 'v3',
    provider: ANTIGRAVITY_PLAN_PROVIDER_ID,
    modelId,
    supportedUrls: {},
    // Generate calls are served from the stream (middleware below).
    doGenerate: () => Promise.reject(new Error('Antigravity plan models answer in streams.')),
    doStream: (options) => runAntigravity(modelId, options, run),
  };
  return wrapLanguageModel({
    model,
    middleware: [generateViaStreamMiddleware()],
    providerId: ANTIGRAVITY_PLAN_PROVIDER_ID,
  });
}
