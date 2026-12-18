import { callLLM } from '@/lib/ai/llm';
import type { ParsedDocumentPart } from '@/lib/document/bundle';
import { countWords } from '@/lib/document/split';
import {
  decodeTopicResponse,
  splitByTopics,
  TOPIC_SPLIT_SYSTEM_PROMPT,
  topicPrompt,
  topicUnits,
  topicUnitWords,
  type TopicSplit,
} from '@/lib/document/topic-split';
import { resolveStageModel } from '@/lib/server/model-config/llm';
import { backgroundWorkspaceId } from '@/lib/server/model-config/runtime';

import type { StepContext } from '@/lib/server/generation/steps/context';

/** The model gets this long to name the topics; past it the split is by length. */
export const TOPIC_SPLIT_TIMEOUT_MS = 120_000;

/** Asks the model for the topics: the response text. */
export type TopicModelCall = (
  input: { system: string; prompt: string },
  signal: AbortSignal,
) => Promise<string>;

/** The document-chapters model (`material.chapters`, the main model unless assigned). */
export function chapterModelCall(ownerId: string): TopicModelCall {
  return async ({ system, prompt }, signal) => {
    const workspaceId = await backgroundWorkspaceId(ownerId);
    const resolved = await resolveStageModel({ stage: 'material-chapters', workspaceId });
    signal.throwIfAborted();
    const result = await callLLM(
      {
        model: resolved.model,
        system,
        prompt,
        temperature: 0,
        maxOutputTokens: 8_192,
        maxRetries: 0,
        abortSignal: signal,
      },
      'material-chapters',
      { retries: 0 },
      resolved.thinkingConfig,
      { enabled: false },
    );
    return result.text;
  };
}

/**
 * Materials too long for one course, split on the topics a model names in
 * them; undefined (the caller splits by length) when the model is not
 * configured, fails, runs out of {@link TOPIC_SPLIT_TIMEOUT_MS}, answers
 * invalid topics, or its topics make one course or too many.
 */
export async function splitDocumentByTopic(
  parts: readonly ParsedDocumentPart[],
  call: TopicModelCall,
  ctx: StepContext,
  timeoutMs = TOPIC_SPLIT_TIMEOUT_MS,
): Promise<TopicSplit | undefined> {
  const words = parts.reduce((sum, part) => sum + countWords(part.text), 0);
  const units = topicUnits(parts, topicUnitWords(words));
  if (units.length < 2) return undefined;
  const timeout = new AbortController();
  const timer = setTimeout(() => timeout.abort(new Error('Topic split timed out')), timeoutMs);
  timer.unref?.();
  const signal = ctx.signal ? AbortSignal.any([ctx.signal, timeout.signal]) : timeout.signal;
  try {
    // Also bounds model lookups and providers that ignore the abort.
    const text = await new Promise<string>((resolve, reject) => {
      const abort = () => reject(signal.reason);
      signal.addEventListener('abort', abort, { once: true });
      call({ system: TOPIC_SPLIT_SYSTEM_PROMPT, prompt: topicPrompt(parts, units) }, signal)
        .then(resolve, reject)
        .finally(() => signal.removeEventListener('abort', abort));
    });
    const topics = decodeTopicResponse(text, units.length);
    const split = splitByTopics(parts, units, topics);
    if (!split) {
      ctx.log.warn(`Topic split: ${topics.length} topic(s) make no usable split; split by length`);
      return undefined;
    }
    ctx.log.info(
      `Topic split: ${topics.length} topic(s) over ${units.length} unit(s) into ${split.segments.length} course(s)`,
    );
    return split;
  } catch (error) {
    ctx.signal?.throwIfAborted();
    ctx.log.warn(
      `Topic split unavailable (${timeout.signal.aborted ? 'timeout' : error instanceof Error ? error.name : 'error'}); split by length`,
      error instanceof Error ? error.message.slice(0, 320) : undefined,
    );
    return undefined;
  } finally {
    clearTimeout(timer);
  }
}
