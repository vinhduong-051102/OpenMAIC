/**
 * Split materials too long for one course into consecutive parts of at most
 * {@link MAX_WORDS_PER_COURSE} words (and within one course's character
 * budget), so a course per part covers the whole material.
 *
 * A word is a run of non-whitespace characters: the text is split on `\s+`.
 * Vietnamese writes each syllable apart, so a syllable counts as one word
 * (a two-syllable word such as "học sinh" counts as two).
 */
import { MAX_WORDS_PER_COURSE } from '@/lib/constants/generation';

import { buildDocumentBundle, type ParsedDocumentImage, type ParsedDocumentPart } from './bundle';

/** At most this many courses are made of one start; past it the parts are cut short again. */
export const MAX_DOCUMENT_PARTS = 20;
/** How full each part's budget is aimed at: headroom for the framing and a boundary snap. */
export const DOCUMENT_PART_FILL_RATIO = 0.85;
/** How far (as a share of a part's size) a cut may move to land on a boundary. */
const SNAP_WINDOW_RATIO = 0.1;

/**
 * A run's part of materials too long for one course: zero-based `index` of
 * `count`, read from the split plan `planId` the first part's run saved.
 */
export interface DocumentPart {
  planId: string;
  index: number;
  count: number;
  /** The topics this part covers, when the materials were split on topics. */
  topics?: string[];
}

/** The words of a text: its runs of non-whitespace characters (split on `\s+`). */
export function countWords(text: string): number {
  let words = 0;
  for (const _ of text.matchAll(/\S+/g)) words += 1;
  return words;
}

/**
 * The parts a `total` (of words, or of characters) makes at most `max` each
 * (1: it fits one). Split, each part is aimed at {@link DOCUMENT_PART_FILL_RATIO}
 * of `max`: headroom for a cut moved to a nearby boundary.
 */
function partsOf(total: number, max: number): number {
  if (max <= 0 || total <= max) return 1;
  return Math.ceil(total / Math.max(1, Math.floor(max * DOCUMENT_PART_FILL_RATIO)));
}

/**
 * The courses a text of `words` words and `chars` characters makes (1: it
 * fits one): enough for at most {@link MAX_WORDS_PER_COURSE} words each, and
 * more when the parts would not fit `textBudget` characters (text of very
 * long words); at most {@link MAX_DOCUMENT_PARTS}.
 */
export function documentPartCount(
  { words, chars }: { words: number; chars: number },
  textBudget: number,
  maxWords = MAX_WORDS_PER_COURSE,
): number {
  return Math.min(
    MAX_DOCUMENT_PARTS,
    Math.max(partsOf(words, maxWords), partsOf(chars, textBudget)),
  );
}

/** Boundaries to cut at, best first: a heading, a blank line, a line, a sentence, a space. */
const BOUNDARIES: RegExp[] = [/\n(?=#{1,6}\s)/g, /\n[ \t]*\n/g, /\n/g, /[.!?。！？]\s/g, /\s/g];

/** The cut nearest `target` in `[low, high]` of the best boundary kind found there; `target` otherwise. */
function snapCut(text: string, target: number, low: number, high: number): number {
  const window = text.slice(low, high);
  for (const pattern of BOUNDARIES) {
    let best = -1;
    for (const match of window.matchAll(pattern)) {
      // Cut after the boundary, so the next part starts at the heading / line.
      const at = low + match.index! + match[0].length;
      if (at <= low || at >= high) continue;
      if (best < 0 || Math.abs(at - target) < Math.abs(best - target)) best = at;
    }
    if (best >= 0) return best;
  }
  return target;
}

function escapeRegex(value: string): string {
  return value.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

function mentions(text: string, imageId: string): boolean {
  return new RegExp(`(?<![\\w-])${escapeRegex(imageId)}(?![\\w-])`).test(text);
}

/**
 * The materials (in bundle order) cut into `count` consecutive parts of about
 * as many words each, each cut moved to a nearby heading, paragraph, line or
 * sentence. A material's images go with the part whose text names them; those
 * its text never names go with the first part of that material.
 */
export function splitDocumentParts(
  parts: readonly ParsedDocumentPart[],
  count: number,
): ParsedDocumentPart[][] {
  const ordered = [...parts].sort((a, b) => a.source.order - b.source.order);
  if (count <= 1) return [ordered];
  const starts: number[] = [];
  let offset = 0;
  for (const part of ordered) {
    starts.push(offset);
    offset += part.text.length;
  }
  const total = offset;
  // Where each word starts, across the materials: the cuts aim at a word count.
  const wordStarts: number[] = [];
  ordered.forEach((part, index) => {
    for (const match of part.text.matchAll(/\S+/g)) wordStarts.push(starts[index]! + match.index!);
  });
  const targetAt = (k: number): number =>
    wordStarts.length > 0
      ? wordStarts[Math.min(wordStarts.length - 1, Math.round((k * wordStarts.length) / count))]!
      : Math.round((k * total) / count);

  // Global cut offsets, strictly increasing within (0, total).
  const cuts: number[] = [];
  const window = Math.max(1, Math.floor((total / count) * SNAP_WINDOW_RATIO));
  for (let k = 1; k < count; k += 1) {
    const target = targetAt(k);
    const previous = cuts.length > 0 ? cuts[cuts.length - 1]! : 0;
    // No word left between the last cut and this one (few words, many
    // characters): no cut, and one part fewer than aimed at.
    if (target <= previous) continue;
    // A material's start near the target is the best boundary of all.
    const documentStart = starts.find(
      (start) => start > previous && Math.abs(start - target) <= window,
    );
    let cut: number;
    if (documentStart !== undefined) {
      cut = documentStart;
    } else {
      let index = 0;
      while (index + 1 < starts.length && starts[index + 1]! <= target) index += 1;
      const part = ordered[index]!;
      const local = target - starts[index]!;
      const low = Math.max(0, local - window, previous - starts[index]! + 1);
      const high = Math.min(part.text.length, local + window);
      cut = starts[index]! + (low < high ? snapCut(part.text, local, low, high) : local);
    }
    if (cut <= previous) cut = previous + 1;
    if (cut >= total) break;
    cuts.push(cut);
  }
  return segmentsAt(ordered, starts, cuts);
}

/**
 * The materials (in bundle order) cut at `cuts`: offsets into their texts
 * joined in order, increasing, within (0, total). Images go as in
 * {@link splitDocumentParts}.
 */
export function splitDocumentPartsAt(
  parts: readonly ParsedDocumentPart[],
  cuts: readonly number[],
): ParsedDocumentPart[][] {
  const ordered = [...parts].sort((a, b) => a.source.order - b.source.order);
  const starts: number[] = [];
  let offset = 0;
  for (const part of ordered) {
    starts.push(offset);
    offset += part.text.length;
  }
  const kept: number[] = [];
  for (const cut of cuts) {
    if (cut > (kept.at(-1) ?? 0) && cut < offset) kept.push(cut);
  }
  return segmentsAt(ordered, starts, kept);
}

function segmentsAt(
  ordered: readonly ParsedDocumentPart[],
  starts: readonly number[],
  cuts: readonly number[],
): ParsedDocumentPart[][] {
  const last = ordered.at(-1);
  const total = last ? starts[starts.length - 1]! + last.text.length : 0;
  const bounds = [0, ...cuts, total];

  const segments: ParsedDocumentPart[][] = [];
  const imagePlaced = new Set<ParsedDocumentImage>();
  const partSeen = new Set<ParsedDocumentPart>();
  for (let s = 0; s + 1 < bounds.length; s += 1) {
    const from = bounds[s]!;
    const to = bounds[s + 1]!;
    const segment: ParsedDocumentPart[] = [];
    ordered.forEach((part, index) => {
      const start = starts[index]!;
      const end = start + part.text.length;
      if (end <= from || start >= to) return;
      const text = part.text.slice(
        Math.max(0, from - start),
        Math.min(part.text.length, to - start),
      );
      if (!text.trim()) return;
      const firstOfPart = !partSeen.has(part);
      partSeen.add(part);
      const images = part.images.filter((image) => {
        if (imagePlaced.has(image)) return false;
        const named = mentions(text, image.id);
        const unnamedHere = firstOfPart && !mentions(part.text, image.id);
        if (named || unnamedHere) {
          imagePlaced.add(image);
          return true;
        }
        return false;
      });
      segment.push({
        ...part,
        text,
        rawTextLength: text.length,
        images,
      });
    });
    if (segment.length > 0) segments.push(segment);
  }
  return segments;
}

/** The courses the materials make (1: they fit one): their words, and the budget of one course's bundle. */
export function documentPartCountOf(parts: readonly ParsedDocumentPart[]): number {
  const bundle = buildDocumentBundle([...parts]);
  const words = parts.reduce((sum, part) => sum + countWords(part.text), 0);
  return documentPartCount({ words, chars: bundle.totalRawTextLength }, bundle.textContentBudget);
}
