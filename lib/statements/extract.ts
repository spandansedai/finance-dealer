/**
 * @file lib/statements/extract.ts
 * @description Turns a pdf.js document into positioned text lines.
 *
 * Works on any pdf.js build (browser or Node), so the parser can be tested
 * outside the app. Positions go through the page viewport, which undoes page
 * rotation: a landscape statement stored as a rotated portrait page still
 * comes out as left-to-right lines.
 */

import type { TextCell, TextLine } from './types';

/** The slice of the pdf.js API this module uses. */
interface PdfTextItem {
  str: string;
  transform: number[];
  width: number;
  height: number;
}
interface PdfPage {
  getViewport(params: { scale: number }): { transform: number[] };
  getTextContent(): Promise<{ items: unknown[] }>;
}
export interface PdfDocument {
  numPages: number;
  getPage(n: number): Promise<PdfPage>;
}

/** Multiply two 2D affine matrices [a, b, c, d, e, f]. */
function multiply(m1: number[], m2: number[]): number[] {
  return [
    m1[0] * m2[0] + m1[2] * m2[1],
    m1[1] * m2[0] + m1[3] * m2[1],
    m1[0] * m2[2] + m1[2] * m2[3],
    m1[1] * m2[2] + m1[3] * m2[3],
    m1[0] * m2[4] + m1[2] * m2[5] + m1[4],
    m1[1] * m2[4] + m1[3] * m2[5] + m1[5],
  ];
}

interface Placed {
  text: string;
  x0: number;
  x1: number;
  y: number;
  size: number;
}

/** Group placed text fragments into lines, then merge close fragments into cells. */
export function groupIntoLines(items: Placed[], page: number): TextLine[] {
  const sorted = items
    .filter((item) => item.text.trim() !== '')
    .sort((a, b) => a.y - b.y || a.x0 - b.x0);

  const rows: Placed[][] = [];
  for (const item of sorted) {
    const row = rows[rows.length - 1];
    const tolerance = Math.max(1.5, item.size * 0.45);
    if (row && Math.abs(row[0].y - item.y) <= tolerance) {
      row.push(item);
    } else {
      rows.push([item]);
    }
  }

  return rows.map((row) => {
    row.sort((a, b) => a.x0 - b.x0);
    const cells: TextCell[] = [];
    for (const item of row) {
      const last = cells[cells.length - 1];
      // Fragments closer than about one character apart belong to the same cell.
      const joinGap = item.size * 0.9;
      if (last && item.x0 - last.x1 <= joinGap) {
        const spacer = item.x0 - last.x1 > item.size * 0.15 && !last.text.endsWith(' ') ? ' ' : '';
        last.text += spacer + item.text;
        last.x1 = Math.max(last.x1, item.x1);
      } else {
        cells.push({ text: item.text, x0: item.x0, x1: item.x1 });
      }
    }
    for (const cell of cells) cell.text = cell.text.replace(/\s+/g, ' ').trim();
    const y = row.reduce((sum, item) => sum + item.y, 0) / row.length;
    return { page, y, cells: cells.filter((cell) => cell.text !== '') };
  });
}

/** Read every page of a PDF into text lines, in reading order. */
export async function extractLines(doc: PdfDocument): Promise<TextLine[]> {
  const lines: TextLine[] = [];
  for (let n = 1; n <= doc.numPages; n++) {
    const page = await doc.getPage(n);
    const viewport = page.getViewport({ scale: 1 });
    const content = await page.getTextContent();
    const placed: Placed[] = [];
    for (const raw of content.items) {
      const item = raw as Partial<PdfTextItem>;
      if (typeof item.str !== 'string' || !item.transform) continue;
      const m = multiply(viewport.transform, item.transform);
      // Font size is the length of the transformed text-space y axis.
      const size = Math.hypot(m[2], m[3]) || item.height || 8;
      const scale = Math.hypot(viewport.transform[0], viewport.transform[1]) || 1;
      const width = (item.width ?? 0) * scale;
      placed.push({ text: item.str, x0: m[4], x1: m[4] + width, y: m[5], size });
    }
    lines.push(...groupIntoLines(placed, n));
  }
  return lines;
}
