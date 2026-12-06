/**
 * Web-only PDF text extraction.
 *
 * Kept in its own module so `ai-files.ts` can drop the pdfjs-dist chunk and
 * its worker asset from native/Tauri builds with the compile-time
 * `__NATIVE_BUILD__` flag. Native reads attachments in Rust instead
 * (`src-tauri/src/ai/attachment_reader.rs`).
 */

export interface PdfTextLoader {
  getText(data: Uint8Array): string | Promise<string>;
}

interface PdfDoc {
  numPages: number;
  getPage(i: number): Promise<PdfPage>;
}

interface PdfPage {
  getTextContent(): Promise<{ items: unknown[] }>;
}

/** Lazily load pdfjs-dist + its bundled worker and return a text loader. */
export async function createPdfLoader(): Promise<PdfTextLoader> {
  const pdfjs = (await import("pdfjs-dist")) as unknown as {
    getDocument: (opts: unknown) => { promise: Promise<PdfDoc> };
    GlobalWorkerOptions: { workerSrc: string };
  };
  if (!pdfjs.GlobalWorkerOptions.workerSrc) {
    // Bundle the worker as an asset URL (Vite ?url) so text extraction
    // works off the main thread without a CDN.
    const worker =
      (await import("pdfjs-dist/build/pdf.worker.min.mjs?url")) as unknown as {
        default: string;
      };
    pdfjs.GlobalWorkerOptions.workerSrc = worker.default;
  }
  return {
    getText: async (data: Uint8Array): Promise<string> => {
      const doc = await pdfjs.getDocument({ data }).promise;
      const parts: string[] = [];
      for (let i = 1; i <= doc.numPages; i++) {
        const page = await doc.getPage(i);
        const content = await page.getTextContent();
        parts.push(
          content.items
            .map((it) => (it as { str?: string }).str ?? "")
            .join(" "),
        );
      }
      return parts.join("\n\n");
    },
  };
}
