/**
 * The Claude Code model against a scripted CLI: the arguments it gets, the
 * environment it runs with, and how its stream-json output and failures
 * surface. No real CLI, no network.
 */
import { EventEmitter } from 'node:events';
import { PassThrough } from 'node:stream';
import type { ChildProcessWithoutNullStreams } from 'node:child_process';
import { APICallError, generateText, jsonSchema, streamText, tool } from 'ai';
import { describe, expect, it } from 'vitest';
import { vi } from 'vitest';

vi.mock('server-only', () => ({}));

import { claudeCodeEnvironment, readClaudeCodeState } from '@/lib/server/claude-code-plan/cli';
import { claudeCodePlanLanguageModel } from '@/lib/server/claude-code-plan/model';
import { providerActionRequired } from '@/lib/server/llm-error-response';

interface Run {
  args: string[];
  stdin: string;
}

/** A fake CLI that prints these lines once its input is read, then exits. */
function fakeCli(lines: unknown[], { exitCode = 0, stderr = '' } = {}) {
  const runs: Run[] = [];
  const spawn = (args: string[]) => {
    const child = new EventEmitter() as ChildProcessWithoutNullStreams;
    const stdin = new PassThrough();
    const stdout = new PassThrough();
    const errors = new PassThrough();
    Object.assign(child, { stdin, stdout, stderr: errors, kill: () => true });
    const run: Run = { args, stdin: '' };
    runs.push(run);
    stdin.setEncoding('utf8');
    stdin.on('data', (chunk: string) => (run.stdin += chunk));
    stdin.on('end', () => {
      for (const line of lines)
        stdout.write(`${typeof line === 'string' ? line : JSON.stringify(line)}\n`);
      if (stderr) errors.write(stderr);
      stdout.end();
      errors.end();
      setImmediate(() => child.emit('close', exitCode));
    });
    return child;
  };
  return { spawn, runs };
}

const delta = (text: string) => ({
  type: 'stream_event',
  event: { type: 'content_block_delta', index: 0, delta: { type: 'text_delta', text } },
});
const result = (fields: Record<string, unknown> = {}) => ({
  type: 'result',
  subtype: 'success',
  is_error: false,
  result: '',
  stop_reason: 'end_turn',
  usage: { input_tokens: 10, output_tokens: 4, cache_read_input_tokens: 2 },
  ...fields,
});

describe('claudeCodePlanLanguageModel', () => {
  it('streams the answer and runs the CLI without tools, MCP or saved sessions', async () => {
    const cli = fakeCli([
      { type: 'system', subtype: 'init' },
      {
        type: 'stream_event',
        event: { type: 'message_start', message: { id: 'm1', model: 'claude-x' } },
      },
      delta('Xin '),
      delta('chào'),
      result({ result: 'Xin chào' }),
    ]);
    const answer = streamText({
      model: claudeCodePlanLanguageModel('sonnet', cli.spawn),
      system: 'Be kind.',
      prompt: 'Hello',
    });
    expect(await answer.text).toBe('Xin chào');
    const usage = await answer.usage;
    expect(usage.inputTokens).toBe(12);
    expect(usage.outputTokens).toBe(4);
    const [run] = cli.runs;
    expect(run.stdin).toBe('Hello');
    expect(run.args).toEqual(
      expect.arrayContaining([
        '-p',
        '--model',
        'sonnet',
        '--strict-mcp-config',
        '--no-session-persistence',
      ]),
    );
    expect(run.args[run.args.indexOf('--tools') + 1]).toBe('');
    expect(run.args[run.args.indexOf('--system-prompt') + 1]).toContain('Be kind.');
  });

  it('serves generate calls from the stream', async () => {
    const cli = fakeCli([delta('42'), result({ result: '42' })]);
    const { text } = await generateText({
      model: claudeCodePlanLanguageModel('haiku', cli.spawn),
      prompt: 'Answer?',
    });
    expect(text).toBe('42');
  });

  it('turns a tool_call block into a tool call', async () => {
    const cli = fakeCli([
      delta('<tool_call>{"name":"weather","arguments":{"city":"Hanoi"}}</tool_call>'),
      result(),
    ]);
    const { toolCalls, finishReason } = await generateText({
      model: claudeCodePlanLanguageModel('sonnet', cli.spawn),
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
    expect(toolCalls).toHaveLength(1);
    expect(toolCalls[0].toolName).toBe('weather');
    expect(toolCalls[0].input).toEqual({ city: 'Hanoi' });
  });

  it('asks the owner to sign in when the CLI is signed out', async () => {
    const cli = fakeCli([
      result({
        subtype: 'success',
        is_error: true,
        result: 'Invalid API key · Please run /login',
        api_error_status: 401,
      }),
    ]);
    const error = await generateText({
      model: claudeCodePlanLanguageModel('sonnet', cli.spawn),
      prompt: 'Hello',
      maxRetries: 0,
    }).catch((caught: unknown) => caught);
    expect(APICallError.isInstance(error) || error instanceof Error).toBe(true);
    expect(providerActionRequired(error)?.messageKey).toBe('settings.claudeCodePlan.signedOut');
  });

  it('reports a usage limit', async () => {
    const cli = fakeCli([
      result({ is_error: true, result: 'Claude AI usage limit reached', api_error_status: 429 }),
    ]);
    const error = await generateText({
      model: claudeCodePlanLanguageModel('sonnet', cli.spawn),
      prompt: 'Hello',
      maxRetries: 0,
    }).catch((caught: unknown) => caught);
    expect(providerActionRequired(error)?.messageKey).toBe('settings.claudeCodePlan.usageLimit');
  });

  it('fails when the CLI exits without an answer', async () => {
    const cli = fakeCli([], { exitCode: 1, stderr: 'boom' });
    await expect(
      generateText({
        model: claudeCodePlanLanguageModel('sonnet', cli.spawn),
        prompt: 'Hello',
        maxRetries: 0,
      }),
    ).rejects.toThrow();
  });
});

describe('claudeCodeEnvironment', () => {
  it('drops other credentials and OpenMAIC secrets', () => {
    const env = claudeCodeEnvironment({
      PATH: '/usr/bin',
      HOME: '/home/me',
      ANTHROPIC_API_KEY: 'x',
      ANTHROPIC_BASE_URL: 'x',
      CLAUDE_CODE_OAUTH_TOKEN: 'x',
      OPENAI_API_KEY: 'x',
      OPENMAIC_INSTANCE_SECRET: 'x',
      DATABASE_URL: 'x',
      ACCESS_CODE: 'x',
      GITHUB_TOKEN: 'x',
    } as unknown as NodeJS.ProcessEnv);
    expect(env).toEqual({
      PATH: '/usr/bin',
      HOME: '/home/me',
      DISABLE_AUTOUPDATER: '1',
      CLAUDE_CODE_DISABLE_AUTO_MEMORY: '1',
    });
  });
});

describe('readClaudeCodeState', () => {
  it('reads only whether the CLI is signed in', async () => {
    const signedIn = fakeCli([{ loggedIn: true, authMethod: 'claude.ai' }]);
    expect(await readClaudeCodeState(signedIn.spawn)).toBe('connected');
    expect(signedIn.runs[0].args).toEqual(['auth', 'status']);
    const signedOut = fakeCli([{ loggedIn: false }], { exitCode: 1 });
    expect(await readClaudeCodeState(signedOut.spawn)).toBe('signed-out');
  });

  it('reports a missing CLI', async () => {
    const missing = (() => {
      throw Object.assign(new Error('spawn claude ENOENT'), { code: 'ENOENT' });
    }) as unknown as Parameters<typeof readClaudeCodeState>[0];
    expect(await readClaudeCodeState(missing)).toBe('cli-missing');
  });
});
