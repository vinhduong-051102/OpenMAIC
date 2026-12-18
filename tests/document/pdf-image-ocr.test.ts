import { beforeEach, describe, expect, it, vi } from 'vitest';

vi.mock('server-only', () => ({}));
vi.mock('@/lib/logger', () => ({
  createLogger: () => ({ info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() }),
}));

// The PDF: page texts and raw images per page, set by each test.
const pdfPages: { text: string; images: { width: number; height: number }[] }[] = [];
vi.mock('unpdf', () => ({
  getDocumentProxy: async () => ({ numPages: pdfPages.length }),
  extractText: async (_pdf: unknown, options: { mergePages?: boolean }) => {
    const texts = pdfPages.map((page) => page.text);
    return {
      totalPages: texts.length,
      text: options.mergePages ? texts.join('\n').replace(/\s+/g, ' ') : texts,
    };
  },
  extractImages: async (_pdf: unknown, pageNumber: number) =>
    pdfPages[pageNumber - 1].images.map(({ width, height }) => ({
      data: new Uint8ClampedArray(width * height),
      width,
      height,
      channels: 1,
    })),
}));

// The OCR engine: what it reads, and who asked it to start.
const recognized: string[] = [];
const createWorker = vi.fn(async (languages: string[]) => ({
  setParameters: async () => ({}),
  recognize: async () => {
    recognized.push(languages.join('+'));
    return { data: { text: 'Gradient descent\nupdates the weights\n|||', confidence: 88 } };
  },
  terminate: async () => ({}),
}));
vi.mock('tesseract.js', () => ({ createWorker }));

import { parsePDF } from '@/lib/pdf/pdf-providers';
import {
  cleanOcrText,
  OCR_SPARSE_PAGE_WORDS,
  ocrLanguages,
  pdfOcrEnabled,
  readTextInPageImages,
  sparseImagePages,
  withPageOcr,
  type OcrPageInput,
  type OcrRecognizer,
} from '@/lib/pdf/image-ocr';

const words = (n: number) => Array.from({ length: n }, (_, i) => `word${i}`).join(' ');
const image = (width = 800, height = 600) => ({ png: Buffer.from('png'), width, height });

function fakeRecognizer(read: { text: string; confidence: number }, delayMs = 0) {
  const calls: number[] = [];
  const created: string[] = [];
  const create = async (languages: string): Promise<OcrRecognizer> => {
    created.push(languages);
    return {
      recognize: async () => {
        calls.push(1);
        if (delayMs) await new Promise((resolve) => setTimeout(resolve, delayMs));
        return read;
      },
      terminate: async () => {},
    };
  };
  return { create, calls, created };
}

beforeEach(() => {
  pdfPages.length = 0;
  recognized.length = 0;
  createWorker.mockClear();
  delete process.env.OPENMAIC_PDF_OCR;
});

describe('which PDF pages have their images read', () => {
  it('only pages with little text and an image big enough to hold some', () => {
    const pages: OcrPageInput[] = [
      { pageNumber: 1, text: words(OCR_SPARSE_PAGE_WORDS), images: [image()] },
      { pageNumber: 2, text: 'Slide 2', images: [image()] },
      { pageNumber: 3, text: '', images: [] },
      { pageNumber: 4, text: 'Logo', images: [image(64, 64)] },
      { pageNumber: 5, text: words(3), images: [image(64, 64), image(1200, 700)] },
    ];
    const picked = sparseImagePages(pages);
    expect(picked.map((page) => page.pageNumber)).toEqual([2, 5]);
    expect(picked[1].images).toHaveLength(1);
  });

  it('reads Vietnamese too only when the document is Vietnamese', () => {
    expect(ocrLanguages('Machine learning basics, supervised and unsupervised')).toBe('eng');
    expect(
      ocrLanguages('Học máy là một nhánh của trí tuệ nhân tạo, giúp máy tính học từ dữ liệu.'),
    ).toBe('vie+eng');
  });

  it('is on unless turned off', () => {
    expect(pdfOcrEnabled({})).toBe(true);
    expect(pdfOcrEnabled({ OPENMAIC_PDF_OCR: 'off' })).toBe(false);
    expect(pdfOcrEnabled({ OPENMAIC_PDF_OCR: '0' })).toBe(false);
  });

  it('keeps lines that read as words, not plot and axis noise', () => {
    expect(
      cleanOcrText(
        'o eo © —2 o er 2 o ry\nResampling with SMOTE\n2 wl © 2 > 0 0, %\nHọc máy là gì?',
      ),
    ).toBe('Resampling with SMOTE\nHọc máy là gì?');
  });

  it('puts the text read after the page text', () => {
    expect(withPageOcr(['a', 'b'], new Map([[2, 'read']]))).toEqual(['a', 'b\nread']);
  });
});

describe('reading the text in page images', () => {
  const sparse = (n: number): OcrPageInput[] =>
    Array.from({ length: n }, (_, i) => ({ pageNumber: i + 1, text: '', images: [image()] }));

  it('does not start the engine when no page qualifies', async () => {
    const engine = fakeRecognizer({ text: 'x', confidence: 99 });
    const result = await readTextInPageImages(
      [{ pageNumber: 1, text: words(200), images: [image()] }],
      words(200),
      { createRecognizer: engine.create },
    );
    expect(engine.created).toHaveLength(0);
    expect(result.texts.size).toBe(0);
  });

  it('keeps confident text, drops low-confidence text and lines without letters', async () => {
    const good = await readTextInPageImages(sparse(1), '', {
      createRecognizer: fakeRecognizer({
        text: 'Decision tree\n--- |\nSplit on gini',
        confidence: 80,
      }).create,
    });
    expect(good.texts.get(1)).toBe('Decision tree\nSplit on gini');

    const noisy = await readTextInPageImages(sparse(1), '', {
      createRecognizer: fakeRecognizer({ text: 'Asssin ~~ zi', confidence: 30 }).create,
    });
    expect(noisy.texts.size).toBe(0);
    expect(noisy.pagesRead).toBe(1);
  });

  it('stops at the page cap and at the time budget', async () => {
    const capped = fakeRecognizer({ text: 'Neural network', confidence: 90 });
    const atCap = await readTextInPageImages(sparse(5), '', {
      createRecognizer: capped.create,
      maxPages: 2,
    });
    expect(atCap.pagesRead).toBe(2);
    expect(atCap.stoppedEarly).toBe(true);

    let clock = 0;
    const slow = fakeRecognizer({ text: 'Neural network', confidence: 90 });
    const timed = await readTextInPageImages(sparse(10), '', {
      createRecognizer: async (languages) => {
        const recognizer = await slow.create(languages);
        return {
          ...recognizer,
          recognize: async (png) => {
            clock += 1000;
            return recognizer.recognize(png);
          },
        };
      },
      workers: 1,
      budgetMs: 3000,
      now: () => clock,
    });
    expect(timed.pagesRead).toBe(3);
    expect(timed.stoppedEarly).toBe(true);
  });

  it('leaves the text as it was when the engine cannot start', async () => {
    const result = await readTextInPageImages(sparse(2), '', {
      createRecognizer: async () => {
        throw new Error('no language data');
      },
    });
    expect(result.texts.size).toBe(0);
    expect(result.candidates).toBe(2);
  });
});

describe('the local PDF parser with image pages', () => {
  it('adds the text read in image pages before the document is counted', async () => {
    pdfPages.push(
      { text: words(60), images: [{ width: 900, height: 500 }] },
      { text: 'Slide 2', images: [{ width: 900, height: 500 }] },
      { text: '', images: [{ width: 40, height: 40 }] },
    );
    const parsed = await parsePDF({ providerId: 'unpdf' }, Buffer.from('%PDF'));

    // Only page 2: page 1 has its own text, page 3's image is an icon.
    expect(recognized).toHaveLength(1);
    expect(parsed.text).toContain('Slide 2 Gradient descent updates the weights');
    expect(parsed.text).not.toContain('|||');
    expect(parsed.metadata?.ocrPages).toBe(1);
    expect(parsed.metadata?.pdfImages).toHaveLength(3);
  });

  it('parses a PDF without image pages exactly as before, without the engine', async () => {
    pdfPages.push({ text: 'Intro\n\nto  ML', images: [] }, { text: words(50), images: [] });
    const parsed = await parsePDF({ providerId: 'unpdf' }, Buffer.from('%PDF'));
    expect(createWorker).not.toHaveBeenCalled();
    expect(parsed.text).toBe(`Intro to ML ${words(50)}`);
    expect(parsed.metadata?.ocrPages).toBeUndefined();
  });

  it('does not read images when OCR is turned off or the parse is text-only', async () => {
    pdfPages.push({ text: 'Slide', images: [{ width: 900, height: 500 }] });
    process.env.OPENMAIC_PDF_OCR = 'off';
    expect((await parsePDF({ providerId: 'unpdf' }, Buffer.from('%PDF'))).text).toBe('Slide');
    delete process.env.OPENMAIC_PDF_OCR;
    expect(
      (await parsePDF({ providerId: 'unpdf', textOnly: true }, Buffer.from('%PDF'))).text,
    ).toBe('Slide');
    expect(createWorker).not.toHaveBeenCalled();
  });
});
