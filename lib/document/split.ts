/**
 * Split materials too long for one course into consecutive parts, each within
 * one course's text budget, so a run per part covers the whole material.
 */
import { buildDocumentBundle, type ParsedDocumentImage, type ParsedDocumentPart } from './bundle';

/** At most this many courses are made of one start; past it the parts are cut short again. */
export const MAX_DOCUMENT_PARTS = 20;
/** How full each part's budget is aimed at: headroom for the framing and a boundary snap. */
export const DOCUMENT_PART_FILL_RATIO = 0.85;
/** How far (as a share of a part's size) a cut may move to land on a boundary. */
const SNAP_WINDOW_RATIO = 0.1;

/** A run's part of a material too long for one course: zero-based index of count. */
export interface DocumentPart {
  index: number;
  count: number;
}

/** The courses a text of `totalChars` makes at `textBudget` characters each (1: it fits). */
export function documentPartCount(totalChars: number, textBudget: number): number {
  if (totalChars <= textBudget || textBudget <= 0) return 1;
  const perPart = Math.max(1, Math.floor(textBudget * DOCUMENT_PART_FILL_RATIO));
  return Math.min(MAX_DOCUMENT_PARTS, Math.max(2, Math.ceil(totalChars / perPart)));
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
 * equal length, each cut moved to a nearby heading, paragraph, line or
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

  // Global cut offsets, strictly increasing within (0, total).
  const cuts: number[] = [];
  const window = Math.max(1, Math.floor((total / count) * SNAP_WINDOW_RATIO));
  for (let k = 1; k < count; k += 1) {
    const target = Math.round((k * total) / count);
    const previous = cuts.length > 0 ? cuts[cuts.length - 1]! : 0;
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

/** The courses the materials make (1: they fit one), by the bundle one course would build of them. */
export function documentPartCountOf(parts: readonly ParsedDocumentPart[]): number {
  const bundle = buildDocumentBundle([...parts]);
  return documentPartCount(bundle.totalRawTextLength, bundle.textContentBudget);
}
