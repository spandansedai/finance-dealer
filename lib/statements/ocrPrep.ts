/**
 * @file lib/statements/ocrPrep.ts
 * @description Cleans a statement image before OCR. Pure function on RGBA
 * pixels, so it runs the same in the browser and in tests.
 *
 * 1. Greyscale, then black/white with a threshold picked from the image
 *    itself (Otsu's method), which also removes shaded header rows.
 * 2. Wipe table grid lines: any straight run of dark pixels much longer than
 *    a letter is a border, not text. Borders make OCR read cells as garbage.
 */

/** Otsu's threshold: the grey level that best splits ink from paper. */
function otsu(grey: Uint8Array): number {
  const hist = new Array<number>(256).fill(0);
  for (const g of grey) hist[g]++;
  const total = grey.length;
  let sumAll = 0;
  for (let i = 0; i < 256; i++) sumAll += i * hist[i];
  let sumB = 0;
  let weightB = 0;
  let best = 0;
  let threshold = 128;
  for (let t = 0; t < 256; t++) {
    weightB += hist[t];
    if (weightB === 0) continue;
    const weightF = total - weightB;
    if (weightF === 0) break;
    sumB += t * hist[t];
    const meanB = sumB / weightB;
    const meanF = (sumAll - sumB) / weightF;
    const between = weightB * weightF * (meanB - meanF) ** 2;
    if (between > best) {
      best = between;
      threshold = t;
    }
  }
  return threshold;
}

/**
 * Turn `rgba` into clean black text on white, in place.
 * `minLine` is the shortest straight run (in pixels) treated as a border.
 */
export function cleanForOcr(
  rgba: Uint8ClampedArray,
  width: number,
  height: number,
  minLine = { h: 80, v: 55 },
  keepGrey = true,
): void {
  const n = width * height;
  const grey = new Uint8Array(n);
  for (let i = 0; i < n; i++) {
    const o = i * 4;
    const a = rgba[o + 3] / 255;
    // Transparent pixels count as white paper.
    const g = 0.299 * rgba[o] + 0.587 * rgba[o + 1] + 0.114 * rgba[o + 2];
    grey[i] = Math.round(g * a + 255 * (1 - a));
  }
  const threshold = otsu(grey);
  // Light text on a dark background (dark-mode screenshots): flip so ink is dark.
  let darkCount = 0;
  for (let i = 0; i < n; i++) if (grey[i] <= threshold) darkCount++;
  const invert = darkCount > n / 2;

  const ink = new Uint8Array(n);
  for (let i = 0; i < n; i++) ink[i] = (grey[i] <= threshold) !== invert ? 1 : 0;

  const erase = new Uint8Array(n);
  // Horizontal borders.
  for (let y = 0; y < height; y++) {
    let start = -1;
    for (let x = 0; x <= width; x++) {
      const on = x < width && ink[y * width + x] === 1;
      if (on && start < 0) start = x;
      if (!on && start >= 0) {
        if (x - start >= minLine.h) for (let k = start; k < x; k++) erase[y * width + k] = 1;
        start = -1;
      }
    }
  }
  // Vertical borders.
  for (let x = 0; x < width; x++) {
    let start = -1;
    for (let y = 0; y <= height; y++) {
      const on = y < height && ink[y * width + x] === 1;
      if (on && start < 0) start = y;
      if (!on && start >= 0) {
        if (y - start >= minLine.v) for (let k = start; k < y; k++) erase[k * width + x] = 1;
        start = -1;
      }
    }
  }

  for (let i = 0; i < n; i++) {
    // keepGrey: leave the text's own grey shades (thin, faint strokes survive) and
    // only wipe the borders; otherwise pure black and white.
    const g = invert ? 255 - grey[i] : grey[i];
    const v = erase[i] === 1 ? 255 : keepGrey ? g : ink[i] === 1 ? 0 : 255;
    const o = i * 4;
    rgba[o] = v;
    rgba[o + 1] = v;
    rgba[o + 2] = v;
    rgba[o + 3] = 255;
  }
}

/** One recognised word, positioned on the page. */
export interface OcrPlaced {
  text: string;
  x0: number;
  x1: number;
  y: number;
  size: number;
  top: number;
  bottom: number;
  confidence: number;
}

interface OcrBlockLike {
  paragraphs: {
    lines: {
      baseline: { y0: number; y1: number };
      words: { text: string; confidence: number; bbox: { x0: number; y0: number; x1: number; y1: number } }[];
    }[];
  }[];
}

/** Flatten Tesseract blocks into positioned words. Words on one line share its baseline. */
export function wordsFromBlocks(blocks: OcrBlockLike[]): OcrPlaced[] {
  const out: OcrPlaced[] = [];
  for (const block of blocks) {
    for (const paragraph of block.paragraphs) {
      for (const line of paragraph.lines) {
        const y = (line.baseline.y0 + line.baseline.y1) / 2;
        for (const word of line.words) {
          const text = word.text.trim();
          if (!text) continue;
          const { x0, x1, y0, y1 } = word.bbox;
          out.push({ text, x0, x1, y, size: Math.max(8, y1 - y0), top: y0, bottom: y1, confidence: word.confidence });
        }
      }
    }
  }
  return out;
}

const NUMBER_WORD = /^[-(]?\d[\d,]*(\.\d+)?\)?$/;

/**
 * Add numbers the second, sparse-text pass found where the first pass read
 * nothing. Small isolated figures ("0.74", a repeated "3.29") are often
 * skipped by the first pass's layout analysis; the sparse pass finds them.
 * Only confident number words that overlap nothing already read are added.
 */
export function mergeMissingNumbers(primary: OcrPlaced[], sparse: OcrPlaced[]): { words: OcrPlaced[]; added: number } {
  const overlaps = (a: OcrPlaced, b: OcrPlaced) =>
    a.x0 < b.x1 && b.x0 < a.x1 && a.top < b.bottom && b.top < a.bottom;
  const extra = sparse.filter(
    (w) => NUMBER_WORD.test(w.text) && w.confidence >= 70 && !primary.some((p) => overlaps(p, w)),
  );
  return { words: [...primary, ...extra], added: extra.length };
}
