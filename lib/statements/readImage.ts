/**
 * @file lib/statements/readImage.ts
 * @description Reads a statement image (PNG, JPG, WebP; e.g. GBIME statement
 * exports) with OCR, then parses it exactly like a PDF statement.
 *
 * Privacy and offline: OCR runs in a web worker inside this tab. The engine,
 * its WebAssembly core and the English model are served from this app's own
 * /ocr folder (copied there by scripts/copy-ocr-assets.mjs); no CDN or online
 * service is used and the image is never uploaded, stored, or logged.
 */

import { groupIntoLines } from './extract';
import { cleanForOcr, mergeMissingNumbers, wordsFromBlocks, type OcrPlaced } from './ocrPrep';
import { parseStatement } from './parse';
import type { ParsedStatement } from './types';

export type ReadImageResult = { ok: true; statement: ParsedStatement } | { ok: false; message: string };

const MAX_BYTES = 15 * 1024 * 1024;
export const IMAGE_FILE = /\.(png|jpe?g|webp)$/i;
export const isStatementImage = (file: File) => IMAGE_FILE.test(file.name) || /^image\/(png|jpeg|webp)$/.test(file.type);

/** Tesseract reads best when capital letters are ~30px tall; small screenshots are scaled up. */
const MIN_WIDTH = 2000;
const MAX_WIDTH = 4000;

/**
 * Decode and scale the image, then clean it (black and white, table borders
 * wiped; see ocrPrep.ts). Returns null if the browser can't decode it.
 */
async function prepare(file: File): Promise<HTMLCanvasElement | null> {
  let bitmap: ImageBitmap;
  try {
    bitmap = await createImageBitmap(file);
  } catch {
    return null;
  }
  const scale = bitmap.width < MIN_WIDTH ? Math.min(3, MIN_WIDTH / bitmap.width) : bitmap.width > MAX_WIDTH ? MAX_WIDTH / bitmap.width : 1;
  const canvas = document.createElement('canvas');
  canvas.width = Math.round(bitmap.width * scale);
  canvas.height = Math.round(bitmap.height * scale);
  const ctx = canvas.getContext('2d', { willReadFrequently: true });
  if (!ctx) return null;
  ctx.imageSmoothingQuality = 'high';
  ctx.drawImage(bitmap, 0, 0, canvas.width, canvas.height);
  bitmap.close();
  const pixels = ctx.getImageData(0, 0, canvas.width, canvas.height);
  cleanForOcr(pixels.data, canvas.width, canvas.height);
  ctx.putImageData(pixels, 0, 0);
  return canvas;
}

/** "Page: 2 of 2" / "Page 2/3" printed on the image, when OCR read it. */
function pageNumberOf(words: OcrPlaced[]): number | null {
  const text = words.map((w) => w.text).join(' ');
  const m = text.match(/page\s*[:.]?\s*(\d{1,2})\s*(?:of|\/)\s*\d{1,2}/i);
  return m ? Number(m[1]) : null;
}

/**
 * Read one statement from one or more images (e.g. a 2-page statement saved
 * as two PNGs). Pages are put in order by the "Page n of m" they print, so
 * the opening and closing balance can be checked across the whole statement.
 */
export async function readStatementImages(files: File[], onProgress?: (fraction: number) => void): Promise<ReadImageResult> {
  if (files.length === 0) return { ok: false, message: 'Choose a PNG, JPG or WebP image.' };
  if (files.length > 10) return { ok: false, message: 'Choose at most 10 images (one statement) at a time.' };
  for (const file of files) {
    if (!isStatementImage(file)) return { ok: false, message: `${file.name} is not a PNG, JPG or WebP image.` };
    if (file.size > MAX_BYTES) return { ok: false, message: `${file.name} is larger than 15 MB. Check it is the right file.` };
  }

  const { createWorker, OEM, PSM } = await import('tesseract.js');
  const origin = window.location.origin;
  let worker: Awaited<ReturnType<typeof createWorker>> | null = null;
  // Progress: each image is an equal share; within it the first pass is 80%.
  let step = { index: 0, pass: 1 };
  try {
    worker = await createWorker('eng', OEM.LSTM_ONLY, {
      workerPath: `${origin}/ocr/worker.min.js`,
      corePath: `${origin}/ocr/core`,
      langPath: `${origin}/ocr/lang`,
      workerBlobURL: false,
      logger: (m: { status: string; progress: number }) => {
        if (m.status !== 'recognizing text') return;
        const within = step.pass === 1 ? m.progress * 0.8 : 0.8 + m.progress * 0.2;
        onProgress?.((step.index + within) / files.length);
      },
    });

    const pages: { words: OcrPlaced[]; printed: number | null; order: number }[] = [];
    for (let i = 0; i < files.length; i++) {
      const canvas = await prepare(files[i]);
      if (!canvas) return { ok: false, message: `${files[i].name} could not be opened. It may be damaged; try saving it again.` };
      try {
        step = { index: i, pass: 1 };
        await worker.setParameters({ preserve_interword_spaces: '1', tessedit_pageseg_mode: PSM.AUTO });
        const first = await worker.recognize(canvas, {}, { blocks: true });
        const primary = wordsFromBlocks((first.data.blocks ?? []) as unknown as Parameters<typeof wordsFromBlocks>[0]);
        if (primary.length < 5) {
          return { ok: false, message: `No text could be read from ${files[i].name}. Use a sharp, uncropped screenshot or export of the statement.` };
        }
        // Second pass in sparse-text mode: finds small, isolated figures (a balance
        // of "0.74", a repeated amount) that the first pass's layout step skips.
        step = { index: i, pass: 2 };
        await worker.setParameters({ tessedit_pageseg_mode: PSM.SPARSE_TEXT });
        const second = await worker.recognize(canvas, {}, { blocks: true });
        const { words } = mergeMissingNumbers(primary, wordsFromBlocks((second.data.blocks ?? []) as unknown as Parameters<typeof wordsFromBlocks>[0]));
        pages.push({ words, printed: pageNumberOf(words), order: i });
      } finally {
        // Drop the decoded pixels.
        canvas.width = 0;
        canvas.height = 0;
      }
    }

    pages.sort((a, b) => (a.printed ?? Infinity) - (b.printed ?? Infinity) || a.order - b.order);
    const lines = pages.flatMap((page, n) =>
      groupIntoLines(
        page.words.map((w) => ({ text: w.text, x0: w.x0, x1: w.x1, y: w.y, size: w.size })),
        n + 1,
      ),
    );
    const lowConfidence = pages.reduce((sum, p) => sum + p.words.filter((w) => w.confidence < 60 && /\d/.test(w.text)).length, 0);
    const statement = parseStatement(lines);
    // Guessing rows line by line works for clean PDF text, but on OCR text it
    // produces wrong amounts and directions. Without readable column headings, stop.
    if (statement.layout !== 'table') {
      return {
        ok: false,
        message:
          "The table's column headings (Date, Description, Withdraw/Deposit, Balance) couldn't be read, so nothing was imported. Use the full-size image rather than a cropped or shrunk copy.",
      };
    }
    statement.warnings.unshift(
      lowConfidence > 0
        ? `Read from ${files.length === 1 ? 'an image' : `${files.length} images`}. ${lowConfidence} ${lowConfidence === 1 ? 'number was' : 'numbers were'} hard to read; compare every amount and date with the image before saving.`
        : `Read from ${files.length === 1 ? 'an image' : `${files.length} images`}. Compare amounts and dates with the image before saving.`,
    );
    return { ok: true, statement };
  } catch {
    return { ok: false, message: 'The image could not be read. Nothing was saved.' };
  } finally {
    await worker?.terminate().catch(() => undefined);
  }
}
