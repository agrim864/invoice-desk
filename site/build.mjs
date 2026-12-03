import { cp, mkdir, readFile, writeFile } from "node:fs/promises";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const root = fileURLToPath(new URL("../", import.meta.url));
const output = resolve(root, "dist");

async function copy(source, destination = source) {
  const target = resolve(output, destination);
  await mkdir(dirname(target), { recursive: true });
  await cp(resolve(root, source), target, { recursive: true });
}

await mkdir(output, { recursive: true });
await copy("web", ".");
await copy("samples");
await copy("demo");
await copy("invoice.py");
for (const module of ["start.mjs", "browser-backend.mjs", "browser-pdf.mjs"]) {
  await copy("site/" + module, module);
}
await copy("site/demo.html", "demo/index.html");
await copy("site/demo.css", "demo/demo.css");

const index = await readFile(resolve(root, "web/index.html"), "utf-8");
await writeFile(resolve(output, "index.html"),
  index.replace('<script src="./app.js" defer></script>', '<script type="module" src="./start.mjs"></script>'));
const csv = await readFile(resolve(root, "purchase-orders.csv"), "utf-8");
// The bundled register uses a fixed four-column schema with unquoted values.
const orders = csv.trim().split(/\r?\n/).slice(1).map((row) => {
  const columns = row.split(",");
  if (columns.length !== 4 || !/^\d+\.\d{2}$/.test(columns[3])) throw new Error("Invalid PO record: " + row);
  const [id, vendor, currency, total] = columns;
  return { id, vendor, currency, total };
});
await writeFile(resolve(output, "purchase-orders.json"), JSON.stringify(orders));

const pdf = "node_modules/pdfjs-dist/";
await Promise.all([
  copy(pdf + "build/pdf.mjs", "vendor/pdf/pdf.mjs"),
  copy(pdf + "build/pdf.worker.mjs", "vendor/pdf/pdf.worker.mjs"),
  ...["cmaps", "standard_fonts", "iccs", "wasm", "LICENSE"].map((entry) => copy(pdf + entry, "vendor/pdf/" + entry)),
]);
const python = "node_modules/pyodide/";
await Promise.all(["pyodide.mjs", "pyodide.asm.mjs", "pyodide.asm.wasm", "pyodide-lock.json", "python_stdlib.zip"]
  .map((entry) => copy(python + entry, "vendor/python/" + entry)));
await copy("site/licenses", "vendor/python/licenses");
const ocr = "node_modules/tesseract.js/";
await Promise.all([
  copy(ocr + "dist/tesseract.esm.min.js", "vendor/ocr/tesseract.esm.min.js"),
  copy(ocr + "dist/worker.min.js", "vendor/ocr/worker.min.js"),
  copy(ocr + "LICENSE.md", "vendor/ocr/LICENSE.md"),
  ...["lstm", "simd-lstm", "relaxedsimd-lstm"].map((variant) => {
    const module = "tesseract-core-" + variant + ".wasm.js";
    return copy("node_modules/tesseract.js-core/" + module, "vendor/ocr/core/" + module);
  }),
  copy("node_modules/tesseract.js-core/LICENSE", "vendor/ocr/core/LICENSE"),
  copy("node_modules/@tesseract.js-data/eng/4.0.0_best_int/eng.traineddata.gz", "vendor/ocr/lang/eng.traineddata.gz"),
]);
await writeFile(resolve(output, ".nojekyll"), "");
console.log("Built Invoice Desk in dist/");
