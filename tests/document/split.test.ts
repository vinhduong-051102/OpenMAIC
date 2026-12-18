import { describe, expect, it } from 'vitest';

import { buildDocumentBundle, type ParsedDocumentPart } from '@/lib/document/bundle';
import {
  documentPartCount,
  documentPartCountOf,
  MAX_DOCUMENT_PARTS,
  splitDocumentParts,
} from '@/lib/document/split';
import { MAX_PDF_CONTENT_CHARS } from '@/lib/constants/generation';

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

describe('documentPartCount', () => {
  it('makes one course of a text within the budget', () => {
    expect(documentPartCount(0, 1000)).toBe(1);
    expect(documentPartCount(1000, 1000)).toBe(1);
  });

  it('makes enough courses that each part fits with headroom', () => {
    expect(documentPartCount(1001, 1000)).toBe(2);
    expect(documentPartCount(1700, 1000)).toBe(2);
    expect(documentPartCount(1701, 1000)).toBe(3);
    expect(documentPartCount(10_000_000, 1000)).toBe(MAX_DOCUMENT_PARTS);
  });

  it('counts the materials by the bundle one course builds of them', () => {
    expect(documentPartCountOf([part(0, 'short')])).toBe(1);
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

  it('returns the materials whole for one part', () => {
    const parts = [part(1, 'second'), part(0, 'first')];
    expect(splitDocumentParts(parts, 1)).toEqual([[parts[1], parts[0]]]);
  });
});
