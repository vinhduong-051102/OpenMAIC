/**
 * The Antigravity model against a scripted ACP agent: the session it opens,
 * the models read from it, how the streamed answer and failures surface, and
 * that the agent's permission requests are refused. No real CLI, no network.
 */
import { EventEmitter } from 'node:events';
import { PassThrough } from 'node:stream';
import type { ChildProcessWithoutNullStreams } from 'node:child_process';
import { generateText, jsonSchema, streamText, tool } from 'ai';
import { describe, expect, it, vi } from 'vitest';

vi.mock('server-only', () => ({}));

import {
  antigravityEnvironment,
  readAntigravityState,
  sessionModels,
} from '@/lib/server/antigravity-plan/cli';
import { antigravityPlanLanguageModel } from '@/lib/server/antigravity-plan/model';
import { providerActionRequired } from '@/lib/server/llm-error-response';

type Message = { id?: number; method?: string; params?: Record<string, unknown> } & Record<
  string,
  unknown
>;

interface Script {
  models?: { modelId: string; name: string }[];
  sessionError?: { code: number; message: string };
  /** Updates sent while a prompt runs, before its answer. */
  updates?: Record<string, unknown>[];
  /** Ask for a permission before answering the prompt. */
  askPermission?: boolean;
  promptResult?: Record<string, unknown>;
  promptError?: { code: number; message: string };
  missing?: boolean;
}

const MODELS = [
  { modelId: 'gemini-4-neon-low', name: 'Gemini 4 Neon (Low)' },
  { modelId: 'claude-sonnet-5-5-low', name: 'Claude Sonnet 5.5 (Low)' },
];

/** A fake `agy acp` that answers ACP requests by this script. */
function fakeAgent(script: Script = {}) {
  const received: Message[] = [];
  const spawn = (args: string[]) => {
    const child = new EventEmitter() as ChildProcessWithoutNullStreams;
    const stdin = new PassThrough();
    const stdout = new PassThrough();
    const stderr = new PassThrough();
    let killed = false;
    Object.assign(child, {
      stdin,
      stdout,
      stderr,
      kill: () => {
        if (!killed) {
          killed = true;
          setImmediate(() => child.emit('close', null));
        }
        return true;
      },
    });
    expect(args).toEqual(['acp']);
    if (script.missing) {
      setImmediate(() =>
        child.emit('error', Object.assign(new Error('spawn agy ENOENT'), { code: 'ENOENT' })),
      );
      return child;
    }
    const send = (message: Record<string, unknown>) =>
      stdout.write(`${JSON.stringify({ jsonrpc: '2.0', ...message })}\n`);
    let sessionId = '';
    let promptId: number | undefined;
    const answerPrompt = () => {
      for (const update of script.updates ?? [])
        send({ method: 'session/update', params: { sessionId, update } });
      if (script.promptError) send({ id: promptId, error: script.promptError });
      else send({ id: promptId, result: script.promptResult ?? { stopReason: 'end_turn' } });
    };
    let buffer = '';
    stdin.setEncoding('utf8');
    stdin.on('data', (chunk: string) => {
      buffer += chunk;
      let newline = buffer.indexOf('\n');
      while (newline >= 0) {
        const message = JSON.parse(buffer.slice(0, newline)) as Message;
        buffer = buffer.slice(newline + 1);
        newline = buffer.indexOf('\n');
        received.push(message);
        switch (message.method) {
          case 'initialize':
            send({
              id: message.id,
              result: {
                protocolVersion: 1,
                agentCapabilities: { sessionCapabilities: { close: {} } },
              },
            });
            break;
          case 'session/new':
            if (script.sessionError) send({ id: message.id, error: script.sessionError });
            else {
              sessionId = `s${received.length}`;
              send({
                id: message.id,
                result: {
                  sessionId,
                  models: {
                    availableModels: script.models ?? MODELS,
                    currentModelId: 'gemini-4-neon-low',
                  },
                },
              });
            }
            break;
          case 'session/set_model':
          case 'session/close':
            send({ id: message.id, result: {} });
            break;
          case 'session/prompt':
            promptId = message.id;
            if (script.askPermission)
              send({
                id: 900,
                method: 'session/request_permission',
                params: { sessionId, toolCall: { toolCallId: 't1', name: 'run_command' } },
              });
            else answerPrompt();
            break;
          default:
            // An answer of the client (to the permission request).
            if (message.id === 900) answerPrompt();
        }
      }
    });
    return child;
  };
  return { spawn, received };
}

const say = (text: string) => ({
  sessionUpdate: 'agent_message_chunk',
  content: { type: 'text', text },
});

const usage = {
  inputTokens: 10,
  outputTokens: 4,
  cachedReadTokens: 6,
  cachedWriteTokens: 0,
  thoughtTokens: 1,
  totalTokens: 20,
};

describe('antigravityPlanLanguageModel', () => {
  it('streams the answer from a session with the system prompt added to the agent', async () => {
    const agent = fakeAgent({
      updates: [
        { sessionUpdate: 'agent_thought_chunk', content: { type: 'text', text: 'thinking' } },
        say('Xin '),
        say('chào'),
      ],
      promptResult: { stopReason: 'end_turn', usage },
    });
    const answer = streamText({
      model: antigravityPlanLanguageModel('gemini-4-neon-low', agent.spawn),
      system: 'Be kind.',
      prompt: 'Hello',
    });
    expect(await answer.text).toBe('Xin chào');
    const total = await answer.totalUsage;
    expect(total.inputTokens).toBe(16);
    expect(total.outputTokens).toBe(4);

    const opened = agent.received.find((m) => m.method === 'session/new')!;
    const meta = (opened.params!._meta as { antigravity: Record<string, unknown> }).antigravity;
    expect(opened.params!.mcpServers).toEqual([]);
    expect(meta.systemPrompt).toEqual({ append: expect.stringContaining('Be kind.') });
    expect(meta.disabledTools).toContain('run_command');
    const chosen = agent.received.find((m) => m.method === 'session/set_model')!;
    expect(chosen.params!.modelId).toBe('gemini-4-neon-low');
    const prompt = agent.received.find((m) => m.method === 'session/prompt')!;
    expect(JSON.stringify(prompt.params!.prompt)).toContain('Hello');
    expect(agent.received.some((m) => m.method === 'session/close')).toBe(true);
  });

  it('refuses the agent its own tools', async () => {
    const agent = fakeAgent({ askPermission: true, updates: [say('done')] });
    const { text } = await generateText({
      model: antigravityPlanLanguageModel('gemini-4-neon-low', agent.spawn),
      prompt: 'Run ls',
    });
    expect(text).toBe('done');
    const answer = agent.received.find((m) => m.id === 900 && !m.method)!;
    expect(answer.result).toEqual({ outcome: { outcome: 'cancelled' } });
  });

  it('turns a tool_call block into a tool call', async () => {
    const agent = fakeAgent({
      updates: [
        say('<tool_call>{"name":"weather","arguments":{"city":"Hanoi"}}</tool_call>'),
        say('<tool_result>made up</tool_result>'),
      ],
    });
    const { toolCalls, finishReason, text } = await generateText({
      model: antigravityPlanLanguageModel('claude-sonnet-5-5-low', agent.spawn),
      prompt: 'Weather in Hanoi?',
      tools: {
        weather: tool({
          description: 'Get the weather',
          inputSchema: jsonSchema<{ city: string }>({
            type: 'object',
            properties: { city: { type: 'string' } },
            required: ['city'],
          }),
        }),
      },
    });
    expect(finishReason).toBe('tool-calls');
    expect(text).toBe('');
    expect(toolCalls).toHaveLength(1);
    expect(toolCalls[0].input).toEqual({ city: 'Hanoi' });
    const opened = agent.received.find((m) => m.method === 'session/new')!;
    expect(JSON.stringify(opened.params!._meta)).toContain('weather');
  });

  it.each([
    [
      '\n⚠ Individual quota reached. Please upgrade your subscription to increase your limits. Resets in 116h25m41s.\n',
      'usageLimit',
    ],
    [
      '⚠ Verification required. Please complete verification in your browser.',
      'verificationRequired',
    ],
    ['\n⚠ User location is not supported for the API use.', 'accountIneligible'],
  ])('maps the warning answer "%s" to a message the owner can act on', async (warning, key) => {
    const agent = fakeAgent({ updates: [say(warning)] });
    const error = await generateText({
      model: antigravityPlanLanguageModel('gemini-4-neon-low', agent.spawn),
      prompt: 'Hello',
      maxRetries: 0,
    }).catch((caught: unknown) => caught);
    expect(providerActionRequired(error)?.messageKey).toBe(`settings.antigravityPlan.${key}`);
  });

  it.each([
    [{ code: -32602, message: 'Unknown model ID: gemini-9' }, 'modelUnavailable'],
    [{ code: -32000, message: 'Authentication required' }, 'signedOut'],
    [{ code: -32603, message: 'Internal error: RESOURCE_EXHAUSTED (code 429)' }, 'usageLimit'],
  ])('maps the error answer %j', async (promptError, key) => {
    const agent = fakeAgent({ promptError });
    const error = await generateText({
      model: antigravityPlanLanguageModel('gemini-4-neon-low', agent.spawn),
      prompt: 'Hello',
      maxRetries: 0,
    }).catch((caught: unknown) => caught);
    expect(providerActionRequired(error)?.messageKey).toBe(`settings.antigravityPlan.${key}`);
  });

  it('says so when the CLI is not installed', async () => {
    const agent = fakeAgent({ missing: true });
    const error = await generateText({
      model: antigravityPlanLanguageModel('gemini-4-neon-low', agent.spawn),
      prompt: 'Hello',
      maxRetries: 0,
    }).catch((caught: unknown) => caught);
    expect(providerActionRequired(error)?.messageKey).toBe('settings.antigravityPlan.cliMissing');
  });
});

describe('readAntigravityState', () => {
  it('reads the models from the session the CLI opens', async () => {
    const agent = fakeAgent();
    expect(await readAntigravityState(agent.spawn)).toEqual({
      state: 'connected',
      models: [
        { id: 'gemini-4-neon-low', name: 'Gemini 4 Neon (Low)', vision: false },
        { id: 'claude-sonnet-5-5-low', name: 'Claude Sonnet 5.5 (Low)', vision: false },
      ],
    });
    expect(agent.received.some((m) => m.method === 'session/prompt')).toBe(false);
  });

  it('is signed out when the CLI asks for authentication', async () => {
    const agent = fakeAgent({ sessionError: { code: -32000, message: 'Authentication required' } });
    expect(await readAntigravityState(agent.spawn)).toEqual({ state: 'signed-out', models: [] });
  });

  it('is missing when the CLI is not installed', async () => {
    const agent = fakeAgent({ missing: true });
    expect(await readAntigravityState(agent.spawn)).toEqual({ state: 'cli-missing', models: [] });
  });

  it('ignores malformed model entries', () => {
    expect(
      sessionModels({ models: { availableModels: [{ modelId: 'a' }, { name: 'no id' }, null] } }),
    ).toEqual([{ id: 'a', name: 'a', vision: false }]);
  });
});

describe('antigravityEnvironment', () => {
  it('drops other credentials and OpenMAIC secrets, and turns off auto-update', () => {
    const env = antigravityEnvironment({
      PATH: '/usr/bin',
      HOME: '/home/me',
      GEMINI_HOME: '/home/me/.gemini',
      GEMINI_API_KEY: 'k',
      GOOGLE_API_KEY: 'k',
      GOOGLE_APPLICATION_CREDENTIALS: '/creds.json',
      GOOGLE_GENAI_USE_VERTEXAI: 'true',
      OPENAI_API_KEY: 'k',
      OPENMAIC_ANTIGRAVITY_PLAN_ENABLED: 'true',
      DATABASE_URL: 'postgres://x',
      ACCESS_CODE: 'c',
      SOME_SECRET: 's',
      GITHUB_TOKEN: 't',
    } as unknown as NodeJS.ProcessEnv);
    expect(env).toEqual({
      PATH: '/usr/bin',
      HOME: '/home/me',
      GEMINI_HOME: '/home/me/.gemini',
      AGY_CLI_DISABLE_AUTO_UPDATE: 'true',
    });
  });
});
