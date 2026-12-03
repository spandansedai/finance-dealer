/**
 * @file lib/statements/readPdf.ts
 * @description Opens a statement PDF in the browser and parses it.
 *
 * Privacy: the file is read with pdf.js inside the browser tab. It is never
 * uploaded, stored, or logged; pdf.js logging is switched off and the parsed
 * document is destroyed as soon as its text has been read.
 */

import { extractLines, type PdfDocument } from './extract';
import { parseStatement } from './parse';
import type { ParsedStatement } from './types';

export type ReadPdfResult =
  | { ok: true; statement: ParsedStatement }
  | { ok: false; reason: 'needs-password' | 'wrong-password' | 'unreadable'; message: string };

const MAX_BYTES = 15 * 1024 * 1024;

type PdfJs = typeof import('pdfjs-dist');
let pdfjsPromise: Promise<PdfJs> | null = null;

/** Load pdf.js once, with its parser running in a web worker. */
function loadPdfJs(): Promise<PdfJs> {
  if (!pdfjsPromise) {
    pdfjsPromise = import('pdfjs-dist').then((pdfjs) => {
      if (!pdfjs.GlobalWorkerOptions.workerPort) {
        pdfjs.GlobalWorkerOptions.workerPort = new Worker(
          new URL('pdfjs-dist/build/pdf.worker.min.mjs', import.meta.url),
          { type: 'module' },
        );
      }
      return pdfjs;
    });
  }
  return pdfjsPromise;
}

export async function readStatementPdf(file: File, password?: string): Promise<ReadPdfResult> {
  if (file.size > MAX_BYTES) {
    return { ok: false, reason: 'unreadable', message: 'That file is larger than 15 MB. Statements are usually much smaller; check it is the right file.' };
  }
  const looksLikePdf = file.type === 'application/pdf' || /\.pdf$/i.test(file.name);
  if (!looksLikePdf) {
    return { ok: false, reason: 'unreadable', message: 'Choose a PDF statement (.pdf).' };
  }

  const pdfjs = await loadPdfJs();
  // A fresh copy each attempt: pdf.js hands the buffer to its worker.
  const data = new Uint8Array(await file.arrayBuffer());
  const task = pdfjs.getDocument({
    data,
    password: password || undefined,
    verbosity: pdfjs.VerbosityLevel.ERRORS,
    disableAutoFetch: true,
  });

  let doc: Awaited<typeof task.promise> | null = null;
  try {
    doc = await task.promise;
  } catch (error) {
    await task.destroy().catch(() => undefined);
    const name = (error as { name?: string })?.name;
    const code = (error as { code?: number })?.code;
    if (name === 'PasswordException') {
      // code 1 = a password is required, code 2 = the one given is wrong.
      return code === pdfjs.PasswordResponses.INCORRECT_PASSWORD
        ? { ok: false, reason: 'wrong-password', message: 'That password is not right. Check it and try again. Banks often use your date of birth or part of your account number.' }
        : { ok: false, reason: 'needs-password', message: 'This statement is password protected. Enter its password to open it.' };
    }
    return { ok: false, reason: 'unreadable', message: 'This file could not be opened as a PDF. It may be damaged; try downloading the statement again.' };
  }

  try {
    const lines = await extractLines(doc as unknown as PdfDocument);
    return { ok: true, statement: parseStatement(lines) };
  } catch {
    return { ok: false, reason: 'unreadable', message: 'This statement could not be read. Nothing was saved.' };
  } finally {
    // Destroying the loading task frees the document and its worker-side data.
    await task.destroy().catch(() => undefined);
  }
}
