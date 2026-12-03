import * as pdfjs from "./vendor/pdf/pdf.mjs";

const asset = (file) => new URL(file, import.meta.url).href;
pdfjs.GlobalWorkerOptions.workerSrc = asset("./vendor/pdf/pdf.worker.mjs");

export class PDFReview extends Error {
  constructor(code, message) {
    super(message);
    this.code = code;
  }
}

let ocrWorker;

function startOcr() {
  if (!ocrWorker) {
    ocrWorker = import("./vendor/ocr/tesseract.esm.min.js").then(async ({ default: tesseract }) => {
      const worker = await tesseract.createWorker("eng", 1, {
        corePath: asset("./vendor/ocr/core/"),
        workerPath: asset("./vendor/ocr/worker.min.js"),
        langPath: asset("./vendor/ocr/lang/"),
        workerBlobURL: false,
      });
      await worker.setParameters({ tessedit_pageseg_mode: "6" });
      return worker;
    }).catch((error) => {
      ocrWorker = undefined;
      throw error;
    });
  }
  return ocrWorker;
}

function textLines(items) {
  const positioned = items.filter((item) => item.str?.trim())
    .sort((a, b) => b.transform[5] - a.transform[5] || a.transform[4] - b.transform[4]);
  const lines = [];
  for (const item of positioned) {
    const y = item.transform[5];
    const last = lines.at(-1);
    if (last && Math.abs(last.y - y) <= 1.65) last.items.push(item);
    else lines.push({ y, items: [item] });
  }
  return lines.map(({ items }) => items.sort((a, b) => a.transform[4] - b.transform[4])
    .map(({ str }) => str.trim()).join(" ")).join("\n");
}

const hasText = (text) => (text.match(/[A-Za-z0-9]/g)?.length ?? 0) >= 35;

async function recognizePage(page) {
  const { width, height } = page.getViewport({ scale: 1 });
  const viewport = page.getViewport({ scale: Math.min(2.8, 3000 / Math.max(width, height)) });
  const canvas = document.createElement("canvas");
  canvas.width = Math.ceil(viewport.width);
  canvas.height = Math.ceil(viewport.height);
  try {
    await page.render({ canvas, viewport }).promise;
    const worker = await startOcr();
    const recognition = await worker.recognize(canvas);
    return recognition.data.text;
  } catch (error) {
    console.error("PDF OCR failed", error);
    throw new PDFReview("ocr_failed", "Browser OCR could not read this PDF.");
  } finally {
    canvas.width = canvas.height = 0;
  }
}

export async function readPdf(blob) {
  const task = pdfjs.getDocument({
    data: new Uint8Array(await blob.arrayBuffer()),
    cMapUrl: asset("./vendor/pdf/cmaps/"),
    cMapPacked: true,
    standardFontDataUrl: asset("./vendor/pdf/standard_fonts/"),
    iccUrl: asset("./vendor/pdf/iccs/"),
    wasmUrl: asset("./vendor/pdf/wasm/"),
    isEvalSupported: false,
  });
  try {
    const pdf = await task.promise;
    if (pdf.numPages < 1 || pdf.numPages > 15) {
      throw new PDFReview("page_limit", "The PDF must contain between 1 and 15 pages.");
    }
    const pages = [];
    let usedOcr = false;
    let usedText = false;
    for (let index = 1; index <= pdf.numPages; index += 1) {
      const page = await pdf.getPage(index);
      const text = textLines((await page.getTextContent()).items);
      if (hasText(text)) {
        usedText = true;
        pages.push(text);
      } else {
        const scanned = await recognizePage(page);
        if (!hasText(scanned)) {
          throw new PDFReview("scan_unreadable", "A scanned page returned too little readable text.");
        }
        usedOcr = true;
        pages.push(scanned);
      }
      page.cleanup();
    }
    return { method: usedOcr ? (usedText ? "PDF text + OCR" : "OCR") : "PDF text", text: pages.join("\n") };
  } catch (error) {
    if (error instanceof PDFReview) throw error;
    if (error.name === "PasswordException") {
      throw new PDFReview("locked_pdf", "The PDF requires a password.");
    }
    throw new PDFReview("unreadable_pdf", "The PDF could not be read.");
  } finally {
    await task.destroy();
  }
}
