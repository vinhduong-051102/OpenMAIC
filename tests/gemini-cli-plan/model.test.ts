/**
 * The Gemini CLI model against a scripted CLI: the arguments, system prompt
 * file and environment it runs with, and how its stream-json output and
 * failures surface. No real CLI, no network.
 */
import { EventEmitter } from 'node:events';
import { existsSync, mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { PassThrough } from 'node:stream';
import type { ChildProcessWithoutNullStreams } from 'node:child_process';
import { generateText, jsonSchema, streamText, tool } from 'ai';
import { describe, expect, it, vi } from 'vitest';

vi.mock('server-only', () => ({}));

import {
  geminiCliEnvironment,
  geminiCliSignedIn,
  readGeminiCliState,
} from '@/lib/server/gemini-cli-plan/cli';
import { geminiCliPlanLanguageModel } from '@/lib/server/gemini-cli-plan/model';
import { providerActionRequired } from '@/lib/server/llm-error-response';

interface Run {
  args: string[];
  stdin: string;
  system?: string;
  systemFile?: string;
}

/** A fake CLI that prints these lines once its input is read, then exits. */
function fakeCli(lines: unknown[], { exitCode = 0, stderr = '' } = {}) {
  const runs: Run[] = [];
  const spawn = (args: string[], options: { systemPromptFile?: string } = {}) => {
    const child = new EventEmitter() as ChildProcessWithoutNullStreams;
    const stdin = new PassThrough();
    const stdout = new PassThrough();
    const errors = new PassThrough();
    Object.assign(child, { stdin, stdout, stderr: errors, kill: () => true });
    const run: Run = {
      args,
      stdin: '',
      systemFile: options.systemPromptFile,
      system: options.systemPromptFile ? readFileSync(options.systemPromptFile, 'utf8') : undefined,
    };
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

const init = { type: 'init', session_id: 's1', model: 'gemini-2.5-flash' };
const say = (content: string) => ({ type: 'message', role: 'assistant', content, delta: true });
const success = {
  type: 'result',
  status: 'success',
  stats: { total_tokens: 16, input_tokens: 12, output_tokens: 4, cached: 2, tool_calls: 0 },
};
const failed = (message: string, type = 'Error') => ({
  type: 'result',
  status: 'error',
  error: { type, message },
  stats: {},
});

describe('geminiCliPlanLanguageModel', () => {
  it('streams the answer with the system prompt in a private file', async () => {
    const cli = fakeCli([
      init,
      { type: 'message', role: 'user', content: 'Hello' },
      say('Xin '),
      say('chào'),
      success,
    ]);
    const answer = streamText({
      model: geminiCliPlanLanguageModel('gemini-2.5-flash', cli.spawn),
      system: 'Be kind.',
      prompt: 'Hello',
    });
    expect(await answer.text).toBe('Xin chào');
    const usage = await answer.usage;
    expect(usage.inputTokens).toBe(12);
    expect(usage.outputTokens).toBe(4);
    const [run] = cli.runs;
    expect(run.stdin).toBe('Hello');
    expect(run.args).toEqual([
      '-p',
      '',
      '--output-format',
      'stream-json',
      '--model',
      'gemini-2.5-flash',
      '--skip-trust',
      '--extensions',
      'none',
      '--allowed-mcp-server-names',
      'openmaic-no-mcp-servers',
    ]);
    expect(run.system).toBe('Be kind.');
    // The file is removed once the request ends.
    await new Promise((resolve) => setTimeout(resolve, 20));
    expect(existsSync(run.systemFile!)).toBe(false);
  });

  it('turns a tool_call block into a tool call', async () => {
    const cli = fakeCli([
      init,
      say('<tool_call>{"name":"weather","arguments":{"city":"Hanoi"}}</tool_call>'),
      say('<tool_result>made up</tool_result>'),
      success,
    ]);
    const { toolCalls, finishReason, text } = await generateText({
      model: geminiCliPlanLanguageModel('gemini-2.5-pro', cli.spawn),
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
    expect(cli.runs[0].system).toContain('"weather"');
  });

  it.each([
    [
      'This client is no longer supported for Gemini Code Assist for individuals.',
      'IneligibleTierError',
      'accountIneligible',
    ],
    ['Resource has been exhausted (e.g. check quota). (Status: 429)', 'Error', 'usageLimit'],
    ['Request had invalid authentication credentials (401)', 'Error', 'signedOut'],
    ['Requested entity was not found. (Status: 404)', 'Error', 'modelUnavailable'],
  ])('maps "%s" to a message the owner can act on', async (message, type, key) => {
    const cli = fakeCli([init, failed(message, type)], { exitCode: 1 });
    const error = await generateText({
      model: geminiCliPlanLanguageModel('gemini-2.5-flash', cli.spawn),
      prompt: 'Hello',
      maxRetries: 0,
    }).catch((caught: unknown) => caught);
    expect(providerActionRequired(error)?.messageKey).toBe(`settings.geminiCliPlan.${key}`);
  });

  it('reads the reason from stderr when the CLI exits without a result', async () => {
    const cli = fakeCli([], {
      exitCode: 1,
      stderr: 'IneligibleTierError: UNSUPPORTED_CLIENT',
    });
    const error = await generateText({
      model: geminiCliPlanLanguageModel('gemini-2.5-flash', cli.spawn),
      prompt: 'Hello',
      maxRetries: 0,
    }).catch((caught: unknown) => caught);
    expect(providerActionRequired(error)?.messageKey).toBe(
      'settings.geminiCliPlan.accountIneligible',
    );
  });
});

describe('geminiCliEnvironment', () => {
  it('drops other credentials and OpenMAIC secrets, keeps the Cloud project', () => {
    const env = geminiCliEnvironment({ systemPromptFile: '/tmp/s.md' }, {
      PATH: '/usr/bin',
      HOME: '/home/me',
      GOOGLE_CLOUD_PROJECT: 'my-project',
      GEMINI_API_KEY: 'x',
      GOOGLE_API_KEY: 'x',
      GOOGLE_APPLICATION_CREDENTIALS: '/x.json',
      GOOGLE_GENAI_USE_VERTEXAI: 'true',
      GEMINI_SYSTEM_MD: '/elsewhere.md',
      GEMINI_CLI_AUTH_OVERRIDE: 'gemini-api-key',
      OPENAI_API_KEY: 'x',
      OPENMAIC_INSTANCE_SECRET: 'x',
      DATABASE_URL: 'x',
      ACCESS_CODE: 'x',
      GITHUB_TOKEN: 'x',
    } as unknown as NodeJS.ProcessEnv);
    expect(env).toEqual({
      PATH: '/usr/bin',
      HOME: '/home/me',
      GOOGLE_CLOUD_PROJECT: 'my-project',
      GEMINI_CLI_TRUST_WORKSPACE: 'true',
      GEMINI_CLI_NO_RELAUNCH: 'true',
      GEMINI_SYSTEM_MD: '/tmp/s.md',
    });
  });
});

describe('readGeminiCliState', () => {
  const home = (settings: string | undefined, signedIn: boolean) => {
    const dir = mkdtempSync(join(tmpdir(), 'gemini-home-'));
    if (settings !== undefined) writeFileSync(join(dir, 'settings.json'), settings);
    if (signedIn) writeFileSync(join(dir, 'oauth_creds.json'), '{}');
    return dir;
  };
  const google = '{ "security": { "auth": { "selectedType": "oauth-personal" } } }';

  it('needs Google sign-in chosen and a stored sign-in', async () => {
    expect(await geminiCliSignedIn(home(google, true))).toBe(true);
    expect(await geminiCliSignedIn(home(google, false))).toBe(false);
    expect(
      await geminiCliSignedIn(
        home('{"security":{"auth":{"selectedType":"gemini-api-key"}}}', true),
      ),
    ).toBe(false);
    expect(await geminiCliSignedIn(home(undefined, true))).toBe(false);
  });

  it('checks that the CLI answers', async () => {
    const cli = fakeCli(['0.66.0']);
    expect(await readGeminiCliState(cli.spawn, home(google, true))).toBe('connected');
    expect(cli.runs[0].args).toEqual(['--version']);
    expect(await readGeminiCliState(fakeCli(['0.66.0']).spawn, home(google, false))).toBe(
      'signed-out',
    );
    const missing = (() => {
      throw Object.assign(new Error('spawn gemini ENOENT'), { code: 'ENOENT' });
    }) as unknown as Parameters<typeof readGeminiCliState>[0];
    expect(await readGeminiCliState(missing, home(google, true))).toBe('cli-missing');
  });
});
