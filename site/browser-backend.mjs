const asset = (file) => new URL(file, import.meta.url).href;
const stages = [
  ["received", "Receive PDF", "Checking the selected file."],
  ["extracted", "Extract invoice", "Reading the PDF text or running browser OCR."],
  ["validated", "Validate fields", "Checking required fields and invoice arithmetic."],
  ["matched", "Match purchase order", "Looking up the PO and available balance."],
  ["decision", "Record decision", "Applying policy and saving the audit record."],
];

async function load(file) {
  const response = await fetch(asset(file));
  if (!response.ok) throw new Error("Invoice Desk could not load a required file. Refresh to retry.");
  return response;
}

const samples = load("./samples/catalog.json").then((response) => response.json());
const orders = load("./purchase-orders.json").then((response) => response.json());
// The UI handles errors when it requests these assets.
samples.catch(() => {});
orders.catch(() => {});

function resultOf(request) {
  return new Promise((resolve, reject) => {
    request.onsuccess = () => resolve(request.result);
    request.onerror = () => reject(request.error);
  });
}

function complete(transaction) {
  return new Promise((resolve, reject) => {
    transaction.oncomplete = resolve;
    transaction.onabort = () => reject(transaction.error ?? new Error("Browser storage was interrupted."));
  });
}

let database;
function openDatabase() {
  if (!database) {
    const opening = indexedDB.open("invoice-desk-pages-v1:" + new URL("./", import.meta.url).pathname, 1);
    opening.onupgradeneeded = () => {
      opening.result.createObjectStore("runs", { keyPath: "id" });
      opening.result.createObjectStore("documents");
    };
    database = resultOf(opening).catch((error) => {
      database = undefined;
      throw error;
    });
  }
  return database;
}

async function read(store, key) {
  const db = await openDatabase();
  const target = db.transaction(store, "readonly").objectStore(store);
  return resultOf(key === undefined ? target.getAll() : target.get(key));
}

async function save(record, pdf) {
  const db = await openDatabase();
  const transaction = db.transaction(pdf ? ["runs", "documents"] : ["runs"], "readwrite");
  const done = complete(transaction);
  transaction.objectStore("runs").put(record);
  if (pdf) transaction.objectStore("documents").put(pdf, record.id);
  await done;
}

let loadingPolicy;
function loadPolicy() {
  if (!loadingPolicy) {
    loadingPolicy = Promise.all([
      import("./vendor/python/pyodide.mjs"),
      load("./invoice.py").then((response) => response.text()),
    ]).then(async ([{ loadPyodide }, script]) => {
      const runtime = await loadPyodide({ indexURL: asset("./vendor/python/") });
      runtime.runPython(script + `
import json as _json

def _browser_result(name, arguments):
    return _json.dumps(globals()[name](*_json.loads(arguments)), ensure_ascii=False)
`);
      const invoke = runtime.globals.get("_browser_result");
      return (name, ...args) => JSON.parse(invoke(name, JSON.stringify(args)));
    }).catch((error) => {
      loadingPolicy = undefined;
      throw error;
    });
  }
  return loadingPolicy;
}

const cents = (amount) => Number(amount.replace(".", ""));
const display = (amount) => (amount / 100).toFixed(2);

function purchaseOrders(catalog, history) {
  const committed = new Map();
  for (const { status, invoice } of history) {
    if (status !== "approved") continue;
    committed.set(invoice.po, (committed.get(invoice.po) ?? 0) + cents(invoice.total));
  }
  return catalog.map((order) => {
    const used = committed.get(order.id) ?? 0;
    return { ...order, committed: display(used), remaining: display(cents(order.total) - used) };
  });
}

function fail(run, reason) {
  run.status = "error";
  run.decision = { code: "browser_error", reason, next_step: "Keep this tab open and run the PDF again." };
  for (const stage of run.stages) {
    if (stage.state === "active") Object.assign(stage, { state: "error", detail: reason });
    if (stage.state === "pending") Object.assign(stage, { state: "skipped", detail: "Run stopped before this step." });
  }
}

async function update(run, stage, state, detail) {
  run.last_update = Date.now();
  Object.assign(run.stages[stage], { state, detail });
  await save(run);
}

async function active(run, stage) {
  await update(run, stage, "active", stages[stage][2]);
  // Give the Live run panel time to show this stage even when it completes quickly.
  await new Promise((resolve) => setTimeout(resolve, 720));
}

async function manualReview(run, error) {
  await update(run, 1, "error", error.message);
  for (const stage of run.stages.slice(2, 4)) {
    Object.assign(stage, { state: "skipped", detail: "A usable PDF is needed for this check." });
  }
  run.checks = [{ label: "Document extraction", outcome: "review", detail: error.message }];
  await active(run, 4);
  run.status = "review";
  run.decision = { code: error.code, reason: error.message,
    next_step: "Provide an unlocked, readable PDF, then run the checks again." };
  await update(run, 4, "done", "Routed to manual review.");
}

async function finalize(run, problems, catalog, policy) {
  const db = await openDatabase();
  const transaction = db.transaction("runs", "readwrite");
  const done = complete(transaction);
  const store = transaction.objectStore("runs");
  // Read the current ledger and save the approval in the same transaction, including across tabs.
  const records = store.getAll();
  let failure;
  records.onsuccess = () => {
    try {
      const history = records.result;
      const { invoice, extraction } = run;
      const key = (fields) => fields.vendor && fields.number
        ? policy("normalize", fields.vendor) + ":" + policy("normalize", fields.number) : null;
      const invoiceKey = key(invoice);
      const previous = invoiceKey && history.find((record) => record.status === "approved" && key(record.invoice) === invoiceKey);
      run.matches = policy("match_orders", invoice, purchaseOrders(catalog, history));
      const [status, decision, checks] = policy("decide", invoice, problems, run.matches, previous?.id ?? null, extraction.method);
      Object.assign(run, { status, decision, last_update: Date.now() });
      run.checks.push(...checks);
      Object.assign(run.stages[4], { state: "done", detail: "Decision and audit evidence saved." });
      store.put(run);
    } catch (error) {
      failure = error;
      transaction.abort();
    }
  };
  try {
    await done;
  } catch (error) {
    throw failure ?? error;
  }
}

async function process(run, pdf) {
  try {
    await active(run, 0);
    await update(run, 0, "done", "Saved " + run.filename + " in this browser.");
    await active(run, 1);
    const { readPdf, PDFReview } = await import("./browser-pdf.mjs");
    let extraction;
    try {
      extraction = await readPdf(pdf);
    } catch (error) {
      if (!(error instanceof PDFReview)) throw error;
      await manualReview(run, error);
      return;
    }
    const policy = await loadPolicy();
    const [invoice, issues] = policy("parse_invoice", extraction.text);
    run.invoice = invoice;
    run.extraction = { method: extraction.method, excerpt: extraction.text.slice(0, 3600).trim() };
    const tracked = Object.values(invoice);
    await update(run, 1, "done", `${extraction.method} recovered ${tracked.filter(Boolean).length} of ${tracked.length} tracked fields.`);
    await active(run, 2);
    const [checks, problems] = policy("validate", invoice, issues);
    run.checks = checks;
    await update(run, 2, "done", problems.length ? "Validation found issues." : "Required fields and arithmetic checked.");
    await active(run, 3);
    const catalog = await orders;
    run.matches = policy("match_orders", invoice, purchaseOrders(catalog, await read("runs")));
    const count = run.matches.length;
    await update(run, 3, "done", `${count} candidate purchase order${count === 1 ? "" : "s"} found.`);
    await active(run, 4);
    await finalize(run, problems, catalog, policy);
  } catch (error) {
    console.error("Invoice Desk run failed", error);
    fail(run, "Browser processing could not finish this run.");
    run.last_update = Date.now();
    await save(run);
  }
}

const sampleUrl = ({ filename }) => asset("./samples/" + encodeURIComponent(filename));

async function start(query, body) {
  const sampleId = query.get("sample");
  let filename = query.get("filename") || "invoice.pdf";
  let pdf = body;
  if (sampleId) {
    const sample = (await samples).find(({ id }) => id === sampleId);
    if (!sample) throw new Error("Sample invoice not found.");
    filename = sample.filename;
    pdf = await (await load(sampleUrl(sample))).blob();
  }
  if (!(pdf instanceof Blob) || !pdf.size || pdf.size > 8 * 1024 * 1024) {
    throw new Error("Choose a PDF up to 8 MB.");
  }
  if (await pdf.slice(0, 5).text() !== "%PDF-") throw new Error("Choose a valid PDF file.");
  const run = {
    id: crypto.randomUUID().replaceAll("-", "").slice(0, 12),
    filename, created_at: new Date().toISOString(), last_update: Date.now(), status: "running",
    invoice: null, extraction: null, decision: null, matches: [], checks: [],
    stages: stages.map(([id, label]) => ({ id, label, state: "pending", detail: "" })),
  };
  await save(run, pdf);
  process(run, pdf).catch((error) => console.error("Invoice Desk could not save the run status", error));
  return { id: run.id };
}

function visibleRun(record) {
  if (record.status === "running" && Date.now() - record.last_update >= 5 * 60 * 1000) {
    fail(record, "This run was interrupted before a decision was saved.");
  }
  const { last_update, ...output } = record;
  return output;
}

async function request(path, options = {}) {
  const { pathname, searchParams } = new URL(path, location.origin);
  if (pathname === "/api/samples") return samples;
  if (pathname === "/api/purchase-orders") return purchaseOrders(await orders, await read("runs"));
  if (pathname === "/api/runs") {
    if (options.method === "POST") return start(searchParams, options.body);
    const records = await read("runs");
    return records.sort((a, b) => b.created_at.localeCompare(a.created_at)).map(visibleRun);
  }
  if (pathname.startsWith("/api/runs/")) {
    const record = await read("runs", pathname.split("/").at(-1));
    if (record) return visibleRun(record);
  }
  throw new Error("This page or run could not be found.");
}

async function download(run, endpoint) {
  const source = endpoint === "source";
  const file = source ? await read("documents", run.id)
    : new Blob([JSON.stringify(run, null, 2)], { type: "application/json" });
  if (!file) throw new Error("This source PDF is unavailable in browser storage.");
  const href = URL.createObjectURL(file);
  const anchor = document.createElement("a");
  anchor.href = href;
  anchor.download = source ? run.filename : `invoice-run-${run.id}.json`;
  document.body.append(anchor);
  anchor.click();
  anchor.remove();
  setTimeout(() => URL.revokeObjectURL(href), 2000);
}

export const browserBackend = { request, sampleUrl, download };
