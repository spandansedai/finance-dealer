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
import { cleanForOcr } from './ocrPrep';
import { parseStatement } from './parse';
import type { ParsedStatement, TextLine } from './types';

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

interface OcrWord {
  text: string;
  confidence: number;
  bbox: { x0: number; y0: number; x1: number; y1: number };
}
interface OcrLine {
  words: OcrWord[];
  baseline: { y0: number; y1: number };
}
interface OcrBlock {
  paragraphs: { lines: OcrLine[] }[];
}

/** OCR words -> the same positioned lines the PDF reader produces. */
function linesFromBlocks(blocks: OcrBlock[]): { lines: TextLine[]; lowConfidence: number; words: number } {
  const placed: { text: string; x0: number; x1: number; y: number; size: number }[] = [];
  let lowConfidence = 0;
  for (const block of blocks) {
    for (const paragraph of block.paragraphs) {
      for (const line of paragraph.lines) {
        // Words on one OCR line share its baseline, so descenders (g, y, p) don't split lines.
        const y = (line.baseline.y0 + line.baseline.y1) / 2;
        for (const word of line.words) {
          const text = word.text.trim();
          if (!text) continue;
          if (word.confidence < 60 && /\d/.test(text)) lowConfidence++;
          placed.push({ text, x0: word.bbox.x0, x1: word.bbox.x1, y, size: Math.max(8, word.bbox.y1 - word.bbox.y0) });
        }
      }
    }
  }
  return { lines: groupIntoLines(placed, 1), lowConfidence, words: placed.length };
}

export async function readStatementImage(file: File, onProgress?: (fraction: number) => void): Promise<ReadImageResult> {
  if (!isStatementImage(file)) return { ok: false, message: 'Choose a PNG, JPG or WebP image.' };
  if (file.size > MAX_BYTES) {
    return { ok: false, message: 'That image is larger than 15 MB. Check it is the right file.' };
  }
  const canvas = await prepare(file);
  if (!canvas) return { ok: false, message: 'This image could not be opened. It may be damaged; try saving it again.' };

  const { createWorker, OEM } = await import('tesseract.js');
  const origin = window.location.origin;
  let worker: Awaited<ReturnType<typeof createWorker>> | null = null;
  try {
    worker = await createWorker('eng', OEM.LSTM_ONLY, {
      workerPath: `${origin}/ocr/worker.min.js`,
      corePath: `${origin}/ocr/core`,
      langPath: `${origin}/ocr/lang`,
      workerBlobURL: false,
      logger: (m: { status: string; progress: number }) => {
        if (m.status === 'recognizing text') onProgress?.(m.progress);
      },
    });
    await worker.setParameters({ preserve_interword_spaces: '1' });
    const { data } = await worker.recognize(canvas, {}, { blocks: true });
    const { lines, lowConfidence, words } = linesFromBlocks((data.blocks ?? []) as unknown as OcrBlock[]);
    if (words < 5) {
      return { ok: false, message: 'No text could be read from this image. Use a sharp, uncropped screenshot or export of the statement.' };
    }
    const statement = parseStatement(lines);
    // Guessing rows line by line works for clean PDF text, but on OCR text it
    // produces wrong amounts and directions. Without readable column headings, stop.
    if (statement.layout !== 'table') {
      return {
        ok: false,
        message:
          "The table's column headings (Date, Description, Withdraw/Deposit, Balance) couldn't be read in this image, so nothing was imported. Use the full-size image rather than a cropped or shrunk copy.",
      };
    }
    statement.warnings.unshift(
      lowConfidence > 0
        ? `Read from an image. ${lowConfidence} ${lowConfidence === 1 ? 'number was' : 'numbers were'} hard to read; compare every amount and date with the image before saving.`
        : 'Read from an image. Compare amounts and dates with the image before saving.',
    );
    return { ok: true, statement };
  } catch {
    return { ok: false, message: 'The image could not be read. Nothing was saved.' };
  } finally {
    await worker?.terminate().catch(() => undefined);
    // Drop the decoded pixels.
    canvas.width = 0;
    canvas.height = 0;
  }
}
