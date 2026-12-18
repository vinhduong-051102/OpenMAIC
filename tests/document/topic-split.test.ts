import { describe, expect, it, vi } from 'vitest';

import type { ParsedDocumentPart } from '@/lib/document/bundle';
import { countWords, MAX_DOCUMENT_PARTS } from '@/lib/document/split';
import {
  decodeTopicResponse,
  packTopics,
  splitByTopics,
  topicPrompt,
  topicUnits,
  topicUnitWords,
  type TopicUnit,
} from '@/lib/document/topic-split';
import { MAX_WORDS_PER_COURSE } from '@/lib/constants/generation';
import { splitDocumentByTopic } from '@/lib/server/generation/run/topic-split';

function part(order: number, text: string, images: ParsedDocumentPart['images'] = []) {
  return {
    source: { id: `source-${order}`, name: `Source ${order}.pdf`, size: 1024, order },
    text,
    rawTextLength: text.length,
    images,
  } satisfies ParsedDocumentPart;
}

/** `count` sentences of ten words, of topic `name`. */
function sentences(name: string, count: number): string {
  return Array.from(
    { length: count },
    (_, i) => `${name} sentence ${i} has exactly ten words in it here.`,
  ).join(' ');
}

function unit(words: number, start = 0): TopicUnit {
  return { start, end: start + words * 5, words, chars: words * 5, material: 0, snippet: '' };
}

function ctx() {
  return { log: { info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() } } as never;
}

describe('topicUnits', () => {
  it('cuts whole sentences of about the unit size, covering the text', () => {
    const text = sentences('Alpha', 50); // 500 words
    const units = topicUnits([part(0, text)], 100);
    expect(units.length).toBe(5);
    expect(units[0]!.start).toBe(0);
    expect(units.at(-1)!.end).toBe(text.length);
    for (const [i, u] of units.entries()) {
      expect(u.words).toBe(100);
      if (i > 0) expect(u.start).toBe(units[i - 1]!.end);
      // Each unit starts a sentence.
      expect(text.slice(u.start)).toMatch(/^Alpha sentence/);
    }
    expect(units[1]!.snippet.split(' ')).toHaveLength(20);
  });

  it('cuts at twice the unit size when no sentence ends', () => {
    const text = Array.from({ length: 450 }, (_, i) => `w${i}`).join(' ');
    const units = topicUnits([part(0, text)], 100);
    expect(units.map((u) => u.words)).toEqual([200, 200, 50]);
  });

  it('never spans two materials; each material starts a unit', () => {
    const a = sentences('Alpha', 15);
    const b = sentences('Beta', 15);
    const units = topicUnits([part(1, b), part(0, a)], 100);
    expect(units.map((u) => u.material)).toEqual([0, 0, 1, 1]);
    expect(units[2]!.start).toBe(a.length);
    expect(topicPrompt([part(0, a), part(1, b)], units)).toContain('=== Material 2: Source 1.pdf');
  });

  it('sizes units so a long text makes a bounded number', () => {
    expect(topicUnitWords(5_000)).toBe(100);
    expect(topicUnitWords(100_000)).toBeGreaterThan(100);
  });
});

describe('decodeTopicResponse', () => {
  it('reads JSON and a JSON fence', () => {
    const body = '{"topics":[{"start":0,"title":" Intro "},{"start":3,"title":"Trees"}]}';
    expect(decodeTopicResponse(body, 5)).toEqual([
      { start: 0, title: 'Intro' },
      { start: 3, title: 'Trees' },
    ]);
    expect(decodeTopicResponse('```json\n' + body + '\n```', 5)).toHaveLength(2);
  });

  it.each([
    ['not json', 'nope'],
    ['no topics', '{"topics":[]}'],
    ['first not 0', '{"topics":[{"start":1,"title":"A"}]}'],
    ['not increasing', '{"topics":[{"start":0,"title":"A"},{"start":0,"title":"B"}]}'],
    ['out of range', '{"topics":[{"start":0,"title":"A"},{"start":5,"title":"B"}]}'],
    ['empty title', '{"topics":[{"start":0,"title":" "}]}'],
    ['fraction', '{"topics":[{"start":0,"title":"A"},{"start":1.5,"title":"B"}]}'],
  ])('rejects %s', (_, body) => {
    expect(() => decodeTopicResponse(body, 5)).toThrow();
  });
});

describe('packTopics', () => {
  const limits = { maxWords: 1000, maxChars: 1_000_000 };

  it('packs whole consecutive topics into each course', () => {
    const units = Array.from({ length: 6 }, () => unit(300));
    const topics = [
      { start: 0, title: 'A' }, // 600
      { start: 2, title: 'B' }, // 300
      { start: 3, title: 'C' }, // 900
    ];
    expect(packTopics(units, topics, limits)).toEqual([0, 3]);
  });

  it('cuts a topic too long for one course between its units', () => {
    const units = Array.from({ length: 8 }, () => unit(300));
    const topics = [
      { start: 0, title: 'A' }, // 300
      { start: 1, title: 'B' }, // 1500
      { start: 6, title: 'C' }, // 600
    ];
    // A | B1 B2 B3 | B4 B5 + C would be 1200: C opens its own course.
    expect(packTopics(units, topics, limits)).toEqual([0, 1, 4, 6]);
  });

  it('also keeps to the character budget', () => {
    const units = Array.from({ length: 4 }, () => unit(100));
    const topics = units.map((_, start) => ({ start, title: `${start}` }));
    expect(packTopics(units, topics, { maxWords: 10_000, maxChars: 1000 })).toEqual([0, 2]);
  });
});

describe('splitByTopics', () => {
  // Three topics of 4000 words each: two do not fit one course together.
  const topicWords = 4000;
  const texts = ['Alpha', 'Beta', 'Gamma'].map((name) => sentences(name, topicWords / 10));
  const material = part(0, texts.join(' '));
  const units = topicUnits([material], 100);
  const startOf = (name: string) => units.findIndex((u) => u.snippet.startsWith(`${name} `));

  it('cuts the courses where topics start', () => {
    const topics = [
      { start: 0, title: 'Alpha' },
      { start: startOf('Beta'), title: 'Beta' },
      { start: startOf('Gamma'), title: 'Gamma' },
    ];
    const split = splitByTopics([material], units, topics)!;
    expect(split.segments).toHaveLength(3);
    expect(split.titles).toEqual([['Alpha'], ['Beta'], ['Gamma']]);
    for (const [i, segment] of split.segments.entries()) {
      const text = segment.map((p) => p.text).join('');
      expect(text.trim().startsWith(['Alpha', 'Beta', 'Gamma'][i]!)).toBe(true);
      expect(countWords(text)).toBeLessThanOrEqual(MAX_WORDS_PER_COURSE);
    }
    expect(split.segments.map((s) => s[0]!.text).join('')).toBe(material.text);
  });

  it('gives up on one course or too many', () => {
    expect(
      splitByTopics(
        [part(0, sentences('A', 100))],
        topicUnits([part(0, sentences('A', 100))], 100),
        [{ start: 0, title: 'A' }],
      ),
    ).toBeUndefined();
    const many = Array.from({ length: MAX_DOCUMENT_PARTS + 1 }, () => unit(MAX_WORDS_PER_COURSE));
    const manyText = part(0, 'x '.repeat(many.length * MAX_WORDS_PER_COURSE));
    expect(
      splitByTopics(
        [manyText],
        many.map((u, i) => ({ ...u, start: i * MAX_WORDS_PER_COURSE * 2 })),
        many.map((_, start) => ({ start, title: `${start}` })),
      ),
    ).toBeUndefined();
  });
});

describe('splitDocumentByTopic', () => {
  const material = part(
    0,
    ['Alpha', 'Beta', 'Gamma'].map((name) => sentences(name, 400)).join(' '),
  );

  it('asks the model for the topics and splits on them', async () => {
    const call = vi.fn(async ({ prompt }: { prompt: string }) => {
      const lines = prompt.split('\n').filter((line) => line.startsWith('['));
      const at = (name: string) => lines.findIndex((line) => line.includes(`) ${name} `));
      return JSON.stringify({
        topics: ['Alpha', 'Beta', 'Gamma'].map((title) => ({ start: at(title), title })),
      });
    });
    const split = await splitDocumentByTopic([material], call, ctx());
    expect(call).toHaveBeenCalledOnce();
    expect(split?.titles).toEqual([['Alpha'], ['Beta'], ['Gamma']]);
  });

  it('returns nothing (split by length) on a failed, invalid or late answer', async () => {
    await expect(
      splitDocumentByTopic([material], async () => Promise.reject(new Error('down')), ctx()),
    ).resolves.toBeUndefined();
    await expect(
      splitDocumentByTopic([material], async () => 'not json', ctx()),
    ).resolves.toBeUndefined();
    await expect(
      splitDocumentByTopic([material], () => new Promise<string>(() => {}), ctx(), 20),
    ).resolves.toBeUndefined();
  });
});

describe('the requirement of a part split on topics', () => {
  it('names the topics the part covers', async () => {
    const { runRequirements } = await import('@/lib/server/generation/run/engine');
    const input = { requirement: 'Teach it', materialIds: [] } as never;
    const withTopics = runRequirements(input, false, {
      planId: 'p',
      index: 1,
      count: 3,
      topics: ['Trees', 'Forests'],
    });
    expect(withTopics.requirement).toContain('part 2 of 3');
    expect(withTopics.requirement).toContain('This part covers: Trees; Forests.');
    const plain = runRequirements(input, false, { planId: 'p', index: 0, count: 3 });
    expect(plain.requirement).not.toContain('This part covers');
  });
});
