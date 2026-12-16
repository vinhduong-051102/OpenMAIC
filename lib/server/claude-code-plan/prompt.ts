/**
 * How an AI SDK call becomes one Claude Code CLI run, and how its answer
 * becomes text and tool calls again.
 *
 * The CLI takes one system prompt and one user turn and keeps its own tools
 * off, so the conversation so far is written into that turn as a transcript,
 * and OpenMAIC's tools are described in the system prompt: the model asks for
 * one with a `<tool_call>` block, which is parsed out of the answer and
 * returned as an ordinary tool call.
 */
import type { LanguageModelMiddleware } from 'ai';

export type CallOptions = Parameters<
  NonNullable<LanguageModelMiddleware['transformParams']>
>[0]['params'];
type WrapStream = NonNullable<LanguageModelMiddleware['wrapStream']>;
export type StreamPart =
  Awaited<ReturnType<Parameters<WrapStream>[0]['doStream']>>['stream'] extends ReadableStream<
    infer Part
  >
    ? Part
    : never;
export type Warning = Extract<StreamPart, { type: 'stream-start' }>['warnings'][number];

type Message = CallOptions['prompt'][number];
type ToolResultOutput = Extract<
  Extract<Message, { role: 'tool' }>['content'][number],
  { type: 'tool-result' }
>['output'];

export interface ClaudeCodeRequest {
  system: string;
  prompt: string;
  /** Whether the answer is held back until it ends (tool calls or JSON are parsed out of it). */
  buffered: boolean;
  warnings: Warning[];
}

const unsupported = (feature: string, details: string): Warning => ({
  type: 'unsupported',
  feature,
  details,
});

function json(value: unknown): string {
  try {
    return JSON.stringify(value);
  } catch {
    return String(value);
  }
}

function toolOutputText(output: ToolResultOutput): string {
  switch (output.type) {
    case 'text':
    case 'error-text':
      return output.value;
    case 'json':
    case 'error-json':
      return json(output.value);
    case 'execution-denied':
      return `Execution denied${output.reason ? `: ${output.reason}` : ''}`;
    case 'content':
      return output.value
        .map((part) => (part.type === 'text' ? part.text : `[${part.type} omitted]`))
        .join('\n');
    default:
      return json(output);
  }
}

/** One message of the conversation as transcript text. */
function messageText(message: Message, warnings: Warning[], label: string): string {
  if (message.role === 'system') return message.content;
  const parts: string[] = [];
  for (const part of message.content) {
    switch (part.type) {
      case 'text':
        parts.push(part.text);
        break;
      case 'reasoning':
        // Earlier reasoning is not replayed.
        break;
      case 'file': {
        const name = 'filename' in part && part.filename ? ` ${part.filename}` : '';
        parts.push(`[Attachment${name} (${part.mediaType}) omitted]`);
        if (!warnings.some((w) => w.type === 'unsupported' && w.feature === 'file-input'))
          warnings.push(
            unsupported('file-input', `${label} requests send text only; files were left out.`),
          );
        break;
      }
      case 'tool-call':
        parts.push(
          `<tool_call>${json({ id: part.toolCallId, name: part.toolName, arguments: part.input })}</tool_call>`,
        );
        break;
      case 'tool-result':
        parts.push(
          `<tool_result id="${part.toolCallId}" name="${part.toolName}">\n${toolOutputText(part.output)}\n</tool_result>`,
        );
        break;
      default:
        break;
    }
  }
  return parts.join('\n');
}

function toolInstructions(
  options: CallOptions,
  warnings: Warning[],
  label: string,
): string | undefined {
  const choice = options.toolChoice;
  if (!options.tools?.length || choice?.type === 'none') return undefined;
  const tools = options.tools.flatMap((tool) => {
    if (tool.type !== 'function') {
      warnings.push(
        unsupported(`tool ${tool.name}`, `${label} requests offer function tools only.`),
      );
      return [];
    }
    if (choice?.type === 'tool' && tool.name !== choice.toolName) return [];
    return [{ name: tool.name, description: tool.description, parameters: tool.inputSchema }];
  });
  if (!tools.length) return undefined;
  const must =
    choice?.type === 'tool'
      ? `You must call the tool "${choice.toolName}" in this answer.`
      : choice?.type === 'required'
        ? 'You must call at least one tool in this answer.'
        : 'Call a tool only when it helps; otherwise answer normally.';
  return [
    '# Tools',
    'You can call the following tools. To call one, write a block exactly like this, with a JSON object whose "arguments" match the tool\'s parameters:',
    '<tool_call>{"name": "tool_name", "arguments": {}}</tool_call>',
    'You may write several blocks. After your tool calls, stop and wait: the results come back in the next turn inside <tool_result> blocks. Never write a <tool_result> block yourself.',
    must,
    'Available tools (JSON):',
    json(tools),
  ].join('\n');
}

function formatInstructions(options: CallOptions): string | undefined {
  const format = options.responseFormat;
  if (format?.type !== 'json') return undefined;
  return [
    '# Output format',
    'Answer with one JSON value only: no prose, no Markdown code fence.',
    format.name
      ? `It is a ${format.name}${format.description ? `: ${format.description}` : '.'}`
      : '',
    format.schema ? `It must match this JSON Schema:\n${json(format.schema)}` : '',
  ]
    .filter(Boolean)
    .join('\n');
}

/**
 * The CLI run for a call: its system prompt, its one user turn, and what was
 * left out. `label` names the provider in warnings (the Antigravity provider
 * shares this format).
 */
export function buildClaudeCodeRequest(
  options: CallOptions,
  { label = 'Claude Code plan' }: { label?: string } = {},
): ClaudeCodeRequest {
  const warnings: Warning[] = [];
  for (const [feature, value] of Object.entries({
    maxOutputTokens: options.maxOutputTokens,
    temperature: options.temperature,
    topP: options.topP,
    topK: options.topK,
    presencePenalty: options.presencePenalty,
    frequencyPenalty: options.frequencyPenalty,
    seed: options.seed,
    stopSequences: options.stopSequences?.length ? options.stopSequences : undefined,
  })) {
    if (value !== undefined)
      warnings.push(
        unsupported(feature, `${label} requests do not take this setting; it was not sent.`),
      );
  }

  const system: string[] = [];
  const turns: Message[] = [];
  for (const message of options.prompt) {
    if (message.role === 'system') system.push(message.content);
    else turns.push(message);
  }
  const tools = toolInstructions(options, warnings, label);
  const format = formatInstructions(options);
  if (tools) system.push(tools);
  if (format) system.push(format);

  // A single user turn is sent as it is; a longer conversation as a transcript.
  let prompt: string;
  const only = turns.length === 1 && turns[0].role === 'user' ? turns[0] : undefined;
  if (only) {
    prompt = messageText(only, warnings, label);
  } else {
    prompt = [
      'The conversation so far is below. Write the next assistant turn only, without a speaker label or tags.',
      '',
      ...turns.map(
        (message) =>
          `<${message.role}>\n${messageText(message, warnings, label)}\n</${message.role}>`,
      ),
    ].join('\n');
  }

  return {
    system: system.join('\n\n'),
    prompt: prompt.trim() || '(empty message)',
    buffered: !!tools || !!format,
    warnings,
  };
}

export interface ParsedToolCall {
  toolCallId: string;
  toolName: string;
  /** The arguments as a JSON string, as AI SDK tool calls carry them. */
  input: string;
}

const TOOL_CALL = /<tool_call>\s*([\s\S]*?)\s*<\/tool_call>/g;

/** Take the tool calls out of an answer; the rest is its text. */
export function parseToolCalls(
  answer: string,
  toolNames: ReadonlySet<string>,
  newId: () => string,
): { text: string; calls: ParsedToolCall[] } {
  const calls: ParsedToolCall[] = [];
  // The model can go on to invent the results of its own calls: whatever
  // follows the first <tool_result> is not its answer, so it is dropped.
  const invented = answer.search(/<tool_result\b/);
  const ownAnswer = invented >= 0 ? answer.slice(0, invented) : answer;
  const text = ownAnswer.replace(TOOL_CALL, (block, body: string) => {
    let parsed: unknown;
    try {
      parsed = JSON.parse(stripFence(body));
    } catch {
      return block;
    }
    if (typeof parsed !== 'object' || parsed === null) return block;
    const { name, arguments: args } = parsed as { name?: unknown; arguments?: unknown };
    if (typeof name !== 'string' || !toolNames.has(name)) return block;
    calls.push({ toolCallId: newId(), toolName: name, input: json(args ?? {}) });
    return '';
  });
  return { text: calls.length || invented >= 0 ? text.trim() : text, calls };
}

/** A JSON answer without a Markdown code fence around it. */
export function stripFence(text: string): string {
  const fenced = /^\s*```(?:json)?\s*\n?([\s\S]*?)\n?\s*```\s*$/i.exec(text);
  return fenced ? fenced[1] : text.trim();
}
