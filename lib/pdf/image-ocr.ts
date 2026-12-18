/**
 * Reading the text in a PDF's images (OCR) for pages that carry almost no
 * text of their own: scanned slides, screenshots of tables, diagrams. Their
 * text joins the page's text before the document is counted and split into
 * courses, so a deck of image slides is no longer read as a few words.
 *
 * - Only pages with fewer than `OCR_SPARSE_PAGE_WORDS` words and at least one
 *   image big enough to hold text are read; a PDF with full text, or with no
 *   images, is parsed exactly as before and never loads the OCR engine.
 * - The engine is tesseract.js (WebAssembly, no system install). Its language
 *   data is downloaded once into a local cache (`OPENMAIC_OCR_CACHE_DIR`,
 *   default `~/.cache/openmaic/tessdata`); `OPENMAIC_OCR_LANG_PATH` points it at
 *   a local copy instead. `OPENMAIC_PDF_OCR=off` turns the step off.
 * - Bounded: at most `OCR_MAX_PAGES` pages and `OCR_TIME_BUDGET_MS` in all
 *   (pages past the budget keep their own text only), `OCR_WORKERS` workers,
 *   images scaled down to `OCR_MAX_IMAGE_WIDTH`. Text read with low confidence
 *   is dropped. Any failure of the engine leaves the text as it was.
 */
import os from 'node:os';
import path from 'node:path';

import { createLogger } from '@/lib/logger';

const log = createLogger('PdfImageOcr');

/** A page with fewer words than this whose images are read. */
export const OCR_SPARSE_PAGE_WORDS = 40;
/** The smallest image (in pixels) worth reading: icons and bullets are skipped. */
export const OCR_MIN_IMAGE_WIDTH = 200;
export const OCR_MIN_IMAGE_HEIGHT = 80;
/** Text the engine reads with less confidence (0-100) is dropped. */
export const OCR_MIN_CONFIDENCE = 55;
/** Pages read per document, at most. */
export const OCR_MAX_PAGES = 150;
/** Time for the whole document's OCR; it must fit the material extraction's 300 s. */
export const OCR_TIME_BUDGET_MS = 150_000;
export const OCR_WORKERS = 2;
/** Wider images are scaled down first, which bounds the time one image takes. */
export const OCR_MAX_IMAGE_WIDTH = 2000;

export interface OcrImage {
  png: Buffer;
  width: number;
  height: number;
}

export interface OcrPageInput {
  pageNumber: number;
  text: string;
  images: readonly OcrImage[];
}

export interface OcrRecognizer {
  recognize(png: Buffer): Promise<{ text: string; confidence: number }>;
  terminate(): Promise<void>;
}

export interface PageOcrOptions {
  signal?: AbortSignal;
  budgetMs?: number;
  maxPages?: number;
  workers?: number;
  /** The engine; tesseract.js unless a test gives another. */
  createRecognizer?: (languages: string) => Promise<OcrRecognizer>;
  now?: () => number;
}

export interface PageOcrResult {
  /** The text read in each page's images, by page number. */
  texts: Map<number, string>;
  /** Pages that qualified for OCR. */
  candidates: number;
  /** Pages whose images were read (with or without usable text). */
  pagesRead: number;
  /** True when the time budget, the page cap or the caller stopped it early. */
  stoppedEarly: boolean;
}

function wordCount(text: string): number {
  return text.match(/\S+/g)?.length ?? 0;
}

/** Whether OCR is turned on (it is unless `OPENMAIC_PDF_OCR` is off/0/false). */
export function pdfOcrEnabled(
  env: Partial<Record<string, string | undefined>> = process.env,
): boolean {
  const value = env.OPENMAIC_PDF_OCR?.trim().toLowerCase();
  return !(value === 'off' || value === '0' || value === 'false' || value === 'no');
}

/** The pages worth reading: little text of their own, an image big enough to hold some. */
export function sparseImagePages(pages: readonly OcrPageInput[]): OcrPageInput[] {
  return pages
    .filter((page) => wordCount(page.text) < OCR_SPARSE_PAGE_WORDS)
    .map((page) => ({
      ...page,
      images: page.images.filter(
        (image) => image.width >= OCR_MIN_IMAGE_WIDTH && image.height >= OCR_MIN_IMAGE_HEIGHT,
      ),
    }))
    .filter((page) => page.images.length > 0);
}

const VIETNAMESE_LETTERS = /[ăâđêôơưạảấầẩẫậắằẳẵặẹẻẽếềểễệỉịọỏốồổỗộớờởỡợụủứừửữựỳỵỷỹĂÂĐÊÔƠƯ]/g;

/**
 * The engine's languages: English, plus Vietnamese when the document's own text
 * is Vietnamese (reading both is about twice as slow, so only when needed).
 */
export function ocrLanguages(documentText: string): string {
  const marks = documentText.match(VIETNAMESE_LETTERS)?.length ?? 0;
  // Letters only Vietnamese uses, on at least one word in twenty.
  return marks >= 3 && marks >= wordCount(documentText) / 20 ? 'vie+eng' : 'eng';
}

/** The page texts with each page's OCR text after its own. */
export function withPageOcr(pageTexts: readonly string[], ocr: Map<number, string>): string[] {
  return pageTexts.map((text, index) => {
    const read = ocr.get(index + 1);
    return read ? `${text}\n${read}` : text;
  });
}

const WORD_TOKEN = /^[(\["'“‘]*\p{L}[\p{L}\p{M}\p{N}'’.-]*\p{L}[)\]"'”’.,:;!?]*$/u;

/**
 * The lines of OCR text that read as words: at least two word-like tokens,
 * and as many words as noise. Plots, axes and textures read as scattered
 * symbols and single letters, which this leaves out.
 */
export function cleanOcrText(text: string): string {
  return text
    .split('\n')
    .map((line) => line.trim())
    .filter((line) => {
      const tokens = line.split(/\s+/).filter(Boolean);
      const wordsInLine = tokens.filter((token) => WORD_TOKEN.test(token)).length;
      return wordsInLine >= 2 && wordsInLine * 2 >= tokens.length;
    })
    .join('\n');
}

async function tesseractRecognizer(languages: string): Promise<OcrRecognizer> {
  const { createWorker } = await import('tesseract.js');
  const cachePath =
    process.env.OPENMAIC_OCR_CACHE_DIR?.trim() ||
    path.join(
      process.env.XDG_CACHE_HOME || path.join(os.homedir(), '.cache'),
      'openmaic',
      'tessdata',
    );
  const langPath = process.env.OPENMAIC_OCR_LANG_PATH?.trim();
  const worker = await createWorker(languages.split('+'), 1, {
    cachePath,
    ...(langPath ? { langPath } : {}),
  });
  // Extracted images carry no resolution; without one the engine warns per image.
  await worker.setParameters({ user_defined_dpi: '150' });
  return {
    async recognize(png) {
      const { data } = await worker.recognize(png);
      return { text: data.text, confidence: data.confidence };
    },
    async terminate() {
      await worker.terminate();
    },
  };
}

async function scaledDown(image: OcrImage): Promise<Buffer> {
  if (image.width <= OCR_MAX_IMAGE_WIDTH) return image.png;
  const { default: sharp } = await import('sharp');
  return sharp(image.png).resize({ width: OCR_MAX_IMAGE_WIDTH }).png().toBuffer();
}

/**
 * Read the text in the images of `pages` that have little text of their own.
 * Never throws: an engine that cannot start or a page that fails leaves the
 * text without it.
 */
export async function readTextInPageImages(
  pages: readonly OcrPageInput[],
  documentText: string,
  options: PageOcrOptions = {},
): Promise<PageOcrResult> {
  const candidates = sparseImagePages(pages);
  const result: PageOcrResult = {
    texts: new Map(),
    candidates: candidates.length,
    pagesRead: 0,
    stoppedEarly: false,
  };
  if (candidates.length === 0 || options.signal?.aborted) return result;

  const now = options.now ?? Date.now;
  const deadline = now() + (options.budgetMs ?? OCR_TIME_BUDGET_MS);
  const maxPages = options.maxPages ?? OCR_MAX_PAGES;
  const queue = candidates.slice(0, maxPages);
  if (candidates.length > maxPages) result.stoppedEarly = true;
  const languages = ocrLanguages(documentText);
  const create = options.createRecognizer ?? tesseractRecognizer;

  const recognizers: OcrRecognizer[] = [];
  const workerCount = Math.max(1, Math.min(options.workers ?? OCR_WORKERS, queue.length));
  try {
    for (let i = 0; i < workerCount; i++) recognizers.push(await create(languages));
  } catch (error) {
    log.warn('OCR engine unavailable, image text is skipped:', error);
    await Promise.allSettled(recognizers.map((recognizer) => recognizer.terminate()));
    return result;
  }

  const stop = () => options.signal?.aborted || now() >= deadline;
  let next = 0;
  const work = async (recognizer: OcrRecognizer) => {
    while (next < queue.length) {
      if (stop()) {
        result.stoppedEarly = true;
        return;
      }
      const page = queue[next++];
      const parts: string[] = [];
      for (const image of page.images) {
        if (options.signal?.aborted) return;
        try {
          const read = await recognizer.recognize(await scaledDown(image));
          const text = cleanOcrText(read.text);
          if (read.confidence >= OCR_MIN_CONFIDENCE && text) parts.push(text);
        } catch (error) {
          log.warn(`OCR failed on an image of page ${page.pageNumber}:`, error);
        }
      }
      result.pagesRead++;
      if (parts.length > 0) result.texts.set(page.pageNumber, parts.join('\n'));
    }
  };
  try {
    await Promise.all(recognizers.map(work));
  } finally {
    await Promise.allSettled(recognizers.map((recognizer) => recognizer.terminate()));
  }
  if (options.signal?.aborted) result.stoppedEarly = true;
  return result;
}
