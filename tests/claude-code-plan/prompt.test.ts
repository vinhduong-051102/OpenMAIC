import { describe, expect, it } from 'vitest';
import {
  buildClaudeCodeRequest,
  parseToolCalls,
  stripFence,
  type CallOptions,
} from '@/lib/server/claude-code-plan/prompt';

const user = (text: string) => ({
  role: 'user' as const,
  content: [{ type: 'text' as const, text }],
});

describe('buildClaudeCodeRequest', () => {
  it('sends a single user turn as it is, with the system text apart', () => {
    const request = buildClaudeCodeRequest({
      prompt: [{ role: 'system', content: 'Be brief.' }, user('Hello')],
    } as CallOptions);
    expect(request.system).toContain('Be brief.');
    expect(request.prompt).toBe('Hello');
    expect(request.buffered).toBe(false);
    expect(request.warnings).toEqual([]);
  });

  it('writes a transcript for a conversation and warns about unsupported settings', () => {
    const request = buildClaudeCodeRequest({
      prompt: [
        user('Hi'),
        { role: 'assistant', content: [{ type: 'text', text: 'Hello!' }] },
        user('Again'),
      ],
      temperature: 0.2,
    } as CallOptions);
    expect(request.prompt).toContain('<user>');
    expect(request.prompt).toContain('<assistant>');
    expect(request.prompt).toContain('Hello!');
    expect(request.warnings.map((warning) => JSON.stringify(warning)).join()).toContain(
      'temperature',
    );
  });

  it('describes function tools and buffers the answer', () => {
    const request = buildClaudeCodeRequest({
      prompt: [user('Weather?')],
      tools: [
        {
          type: 'function',
          name: 'weather',
          description: 'Get the weather',
          inputSchema: { type: 'object', properties: { city: { type: 'string' } } },
        },
      ],
    } as CallOptions);
    expect(request.buffered).toBe(true);
    expect(request.system).toContain('weather');
    expect(request.system).toContain('<tool_call>');
  });

  it('offers no tools when the tool choice is none', () => {
    const request = buildClaudeCodeRequest({
      prompt: [user('Weather?')],
      tools: [{ type: 'function', name: 'weather', inputSchema: { type: 'object' } }],
      toolChoice: { type: 'none' },
    } as CallOptions);
    expect(request.system).not.toContain('<tool_call>');
  });

  it('asks for JSON when the response format is JSON', () => {
    const request = buildClaudeCodeRequest({
      prompt: [user('List')],
      responseFormat: { type: 'json' },
    } as CallOptions);
    expect(request.buffered).toBe(true);
    expect(request.system).toMatch(/JSON/);
  });
});

describe('parseToolCalls', () => {
  let n = 0;
  const id = () => `call-${++n}`;

  it('takes known tool calls out of the answer', () => {
    const { text, calls } = parseToolCalls(
      'Checking.\n<tool_call>{"name":"weather","arguments":{"city":"Hanoi"}}</tool_call>',
      new Set(['weather']),
      id,
    );
    expect(text).toBe('Checking.');
    expect(calls).toHaveLength(1);
    expect(calls[0].toolName).toBe('weather');
    expect(JSON.parse(calls[0].input)).toEqual({ city: 'Hanoi' });
  });

  it('leaves unknown tools and broken JSON as text', () => {
    const answer =
      '<tool_call>{"name":"other","arguments":{}}</tool_call><tool_call>{oops</tool_call>';
    const { text, calls } = parseToolCalls(answer, new Set(['weather']), id);
    expect(calls).toEqual([]);
    expect(text).toBe(answer);
  });

  it('drops tool results the model invented after its calls', () => {
    const call = '<tool_call>{"name":"weather","arguments":{"city":"Hanoi"}}</tool_call>';
    const { text, calls } = parseToolCalls(
      `${call}\n\n<tool_result>\nError: timeout\n</tool_result>\n\n${call}\n<tool_result>x</tool_result>`,
      new Set(['weather']),
      id,
    );
    expect(calls).toHaveLength(1);
    expect(text).toBe('');
  });

  it('accepts a fenced call body', () => {
    const { calls } = parseToolCalls(
      '<tool_call>\n```json\n{"name":"weather","arguments":{"city":"Hue"}}\n```\n</tool_call>',
      new Set(['weather']),
      id,
    );
    expect(calls).toHaveLength(1);
  });
});

describe('stripFence', () => {
  it('removes a Markdown code fence', () => {
    expect(stripFence('```json\n{"a":1}\n```')).toBe('{"a":1}');
    expect(stripFence('  {"a":1}  ')).toBe('{"a":1}');
  });
});
