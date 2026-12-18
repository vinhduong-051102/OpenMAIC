import { describe, expect, it } from 'vitest';

import { buildDocumentBundle, type ParsedDocumentPart } from '@/lib/document/bundle';
import {
  countWords,
  documentPartCount,
  documentPartCountOf,
  MAX_DOCUMENT_PARTS,
  splitDocumentParts,
} from '@/lib/document/split';
import { MAX_PDF_CONTENT_CHARS, MAX_WORDS_PER_COURSE } from '@/lib/constants/generation';

function part(
  order: number,
  text: string,
  images: ParsedDocumentPart['images'] = [],
): ParsedDocumentPart {
  return {
    source: { id: `source-${order}`, name: `Source ${order}.pdf`, size: 1024, order },
    text,
    rawTextLength: text.length,
    images,
  };
}

function image(id: string) {
  return { id, src: `data:image/png;base64,${id}`, pageNumber: 1 };
}

/** A long text of headed sections of `size` characters each. */
function sections(count: number, size: number): string {
  return Array.from({ length: count }, (_, i) => {
    const heading = `# Section ${i + 1}\n`;
    const sentence = `Sentence of section ${i + 1}. `;
    return heading + sentence.repeat(Math.ceil(size / sentence.length)).slice(0, size) + '\n\n';
  }).join('');
}

describe('countWords', () => {
  it('counts runs of non-whitespace (split on \\s+)', () => {
    expect(countWords('')).toBe(0);
    expect(countWords('   \n\t ')).toBe(0);
    expect(countWords('one two  three\nfour\tfive')).toBe(5);
    expect(countWords('  leading and trailing  ')).toBe(3);
    // Vietnamese: each syllable counts as one word.
    expect(countWords('Học sinh học bài.')).toBe(4);
    // Punctuation stays with its word.
    expect(countWords('Hello, world! (x = 1)')).toBe(5);
  });
});

describe('documentPartCount', () => {
  const chars = { words: 0, chars: 0 };

  it('makes one course of a text within the most words and the budget', () => {
    expect(documentPartCount(chars, 1000)).toBe(1);
    expect(documentPartCount({ words: 100, chars: 1000 }, 1000, 100)).toBe(1);
  });

  it('makes enough courses of at most the most words each, with headroom', () => {
    expect(documentPartCount({ words: 101, chars: 0 }, 1000, 100)).toBe(2);
    expect(documentPartCount({ words: 170, chars: 0 }, 1000, 100)).toBe(2);
    expect(documentPartCount({ words: 171, chars: 0 }, 1000, 100)).toBe(3);
    expect(documentPartCount({ words: MAX_WORDS_PER_COURSE, chars: 0 }, 1000_000)).toBe(1);
    expect(documentPartCount({ words: MAX_WORDS_PER_COURSE + 1, chars: 0 }, 1000_000)).toBe(2);
  });

  it('makes more courses when the parts would not fit the character budget', () => {
    expect(documentPartCount({ words: 10, chars: 1001 }, 1000, 100)).toBe(2);
    expect(documentPartCount({ words: 10, chars: 1701 }, 1000, 100)).toBe(3);
  });

  it('makes at most MAX_DOCUMENT_PARTS courses', () => {
    expect(documentPartCount({ words: 10_000_000, chars: 0 }, 1000)).toBe(MAX_DOCUMENT_PARTS);
    expect(documentPartCount({ words: 0, chars: 10_000_000 }, 1000)).toBe(MAX_DOCUMENT_PARTS);
  });

  it('counts the materials by their words and the bundle one course builds of them', () => {
    expect(documentPartCountOf([part(0, 'short')])).toBe(1);
    // Within the character budget, but over the most words: split by words.
    const words = 'từ '.repeat(MAX_WORDS_PER_COURSE + 1);
    expect(words.length).toBeLessThan(MAX_PDF_CONTENT_CHARS);
    expect(documentPartCountOf([part(0, words)])).toBe(2);
    // One long run of characters: split by the character budget.
    expect(documentPartCountOf([part(0, 'x'.repeat(MAX_PDF_CONTENT_CHARS * 2))])).toBe(3);
  });
});

describe('splitDocumentParts', () => {
  it('keeps every character, in order, across the parts', () => {
    const parts = [part(0, sections(12, 9000)), part(1, sections(5, 7000))];
    const count = documentPartCountOf(parts);
    expect(count).toBeGreaterThan(1);
    const segments = splitDocumentParts(parts, count);
    expect(segments).toHaveLength(count);
    for (const order of [0, 1]) {
      const joined = segments
        .flat()
        .filter((p) => p.source.order === order)
        .map((p) => p.text)
        .join('');
      expect(joined).toBe(parts[order]!.text);
    }
  });

  it('makes each part fit one course without being cut short', () => {
    const parts = [part(0, sections(40, 5000))];
    const segments = splitDocumentParts(parts, documentPartCountOf(parts));
    for (const segment of segments) {
      const bundle = buildDocumentBundle(segment);
      expect(bundle.totalRawTextLength).toBeLessThanOrEqual(bundle.textContentBudget);
    }
  });

  it('cuts at a heading when one is near', () => {
    const parts = [part(0, sections(40, 3000))];
    const segments = splitDocumentParts(parts, 3);
    for (const segment of segments.slice(1)) {
      expect(segment[0]!.text.startsWith('# Section')).toBe(true);
    }
  });

  it('sends each image with the part that names it, and unnamed ones with the first', () => {
    const text = `${'a '.repeat(30_000)}see img_1\n\n${'b '.repeat(30_000)}see img_2`;
    const parts = [part(0, text, [image('img_1'), image('img_2'), image('img_3')])];
    const segments = splitDocumentParts(parts, 2);
    expect(segments).toHaveLength(2);
    expect(segments[0]![0]!.images.map((i) => i.id)).toEqual(['img_1', 'img_3']);
    expect(segments[1]![0]!.images.map((i) => i.id)).toEqual(['img_2']);
  });

  it('cuts at about as many words each, not as many characters', () => {
    // Long words first, short ones after: equal characters would put the cut
    // far from the middle word.
    const text = `${'longword '.repeat(1000)}\n\n${'a '.repeat(1000)}`;
    const segments = splitDocumentParts([part(0, text)], 2);
    expect(segments).toHaveLength(2);
    const words = segments.map((segment) => countWords(segment[0]!.text));
    expect(words[0]! + words[1]!).toBe(2000);
    expect(Math.abs(words[0]! - words[1]!)).toBeLessThanOrEqual(200);
  });

  it('keeps every part within the most words, give or take a boundary snap', () => {
    const text = sections(60, 3000);
    const parts = [part(0, text)];
    const count = documentPartCountOf(parts);
    expect(count).toBeGreaterThan(1);
    for (const segment of splitDocumentParts(parts, count)) {
      const words = segment.reduce((sum, p) => sum + countWords(p.text), 0);
      expect(words).toBeLessThanOrEqual(MAX_WORDS_PER_COURSE);
    }
  });

  it('makes fewer parts than aimed at when no word is left for one, never cutting a word', () => {
    const text = `alpha${' '.repeat(100_000)}omega`;
    const segments = splitDocumentParts([part(0, text)], 3);
    expect(segments).toHaveLength(2);
    expect(segments.map((segment) => segment[0]!.text.trim())).toEqual(['alpha', 'omega']);
  });

  it('returns the materials whole for one part', () => {
    const parts = [part(1, 'second'), part(0, 'first')];
    expect(splitDocumentParts(parts, 1)).toEqual([[parts[1], parts[0]]]);
  });
});
