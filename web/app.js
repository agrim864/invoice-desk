"use strict";

const $ = (id) => document.getElementById(id);
const labels = {
  idle: "Awaiting invoice",
  running: "Running",
  approved: "Approved",
  review: "Needs review",
  duplicate: "Duplicate",
  error: "System error",
};
const stageLabels = {
  received: "Received",
  extracted: "Extracted",
  validated: "Validated",
  matched: "Matched",
  decision: "Decision",
};
const viewLabels = { desk: "Review desk", history: "Run history", "purchase-orders": "Purchase orders" };
const state = {
  view: "desk",
  selection: null,
  run: null,
  viewingSaved: false,
  launching: false,
  pollVersion: 0,
  samples: [],
  history: [],
};

function node(tag, className, value) {
  const element = document.createElement(tag);
  if (className) element.className = className;
  if (value !== undefined) element.textContent = value;
  return element;
}

function icon(name) {
  const namespace = "http://www.w3.org/2000/svg";
  const svg = document.createElementNS(namespace, "svg");
  const use = document.createElementNS(namespace, "use");
  svg.setAttribute("class", "icon");
  svg.setAttribute("aria-hidden", "true");
  use.setAttribute("href", "#i-" + name);
  svg.append(use);
  return svg;
}

async function request(url, options) {
  if (globalThis.invoiceDeskBrowser) return globalThis.invoiceDeskBrowser.request(url, options);
  const response = await fetch(url, { cache: "no-store", ...options });
  const value = await response.json().catch(() => null);
  if (!response.ok || value === null) {
    throw new Error(value?.error || "The server returned an unexpected response. Try again.");
  }
  return value;
}

function statusBadge(status, element = node("span")) {
  const key = Object.hasOwn(labels, status) ? status : "idle";
  element.className = "status " + key;
  element.dataset.status = key;
  element.textContent = labels[key];
  return element;
}

function money(value, currency) {
  if (value === undefined || value === null || value === "") return "—";
  const amount = Number(value);
  if (!Number.isFinite(amount)) return String(value);
  const options = { minimumFractionDigits: 2, maximumFractionDigits: 2 };
  if (currency && /^[A-Z]{3}$/.test(currency)) {
    return new Intl.NumberFormat("en-US", { ...options, style: "currency", currency }).format(amount);
  }
  return new Intl.NumberFormat("en-US", options).format(amount);
}

function display(value) {
  return value === null || value === undefined || value === "" ? "—" : value;
}

function dateAndTime(value) {
  const date = new Date(value);
  return Number.isNaN(date.valueOf()) ? display(value) : new Intl.DateTimeFormat(undefined, {
    dateStyle: "medium", timeStyle: "short",
  }).format(date);
}

function setError(message = "") {
  $("app-error").textContent = message;
  $("app-error").hidden = !message;
}

function canStart(run) {
  return Boolean(state.selection) && !state.launching && run?.status !== "running";
}

function renderSelection() {
  const selected = state.selection;
  $("selected-file").hidden = !selected;
  $("selected-empty").hidden = Boolean(selected);
  $("selected-name").textContent = selected?.filename || "";
  $("selected-name").title = selected?.filename || "";
  $("sample-description").textContent = selected?.sample?.description || "";
  $("sample-description").hidden = !selected?.sample?.description;
  $("run-checks").disabled = !canStart(state.run);
  $("run-checks").firstElementChild.textContent =
    state.run?.status === "running" ? "Running checks…" : state.launching ? "Starting…" : "Run checks";
  document.querySelectorAll(".sample-row").forEach((row) => {
    const active = row.dataset.sampleId === selected?.sample?.id;
    row.classList.toggle("selected", active);
    row.querySelector("button").setAttribute("aria-pressed", String(active));
  });
}

function chooseFile(file) {
  if (!file) return;
  if (!file.name.toLowerCase().endsWith(".pdf")) {
    setError("Choose an invoice with a .pdf extension.");
    return;
  }
  state.selection = { file, filename: file.name };
  setError();
  renderSelection();
}

function renderSamples() {
  const list = $("samples");
  if (!state.samples.length) {
    list.replaceChildren(node("p", "muted", "Sample invoices are unavailable."));
    return;
  }
  const rows = state.samples.map((sample) => {
    const row = node("div", "sample-row");
    row.dataset.sampleId = sample.id;
    const button = node("button", "sample-button");
    button.type = "button";
    button.dataset.testid = "sample-" + sample.id;
    button.setAttribute("aria-pressed", "false");
    button.title = sample.description;
    button.append(icon("file"), node("span", "", sample.title));
    button.addEventListener("click", () => {
      $("file-input").value = "";
      state.selection = { sample, filename: sample.filename };
      setError();
      renderSelection();
    });
    const link = node("a", "icon-button");
    link.href = globalThis.invoiceDeskBrowser?.sampleUrl(sample) || "/sample/" + encodeURIComponent(sample.id);
    link.setAttribute("download", sample.filename);
    link.setAttribute("aria-label", "Download " + sample.title);
    link.title = "Download PDF";
    link.append(icon("download"));
    row.append(button, link);
    return row;
  });
  list.replaceChildren(...rows);
  renderSelection();
}

function renderStages(run) {
  const pendingStages = Object.entries(stageLabels).map(([id, label]) => ({ id, label, state: "pending" }));
  const stages = run?.stages?.length ? run.stages : pendingStages;
  const items = stages.map((stage, index) => {
    const item = node("li", "stage");
    item.dataset.testid = "stage-" + stage.id;
    item.dataset.state = stage.state;
    if (stage.state === "active") item.setAttribute("aria-current", "step");
    const marker = node("span", "stage-dot");
    marker.setAttribute("aria-label", { pending: "Pending", active: "In progress", done: "Completed", skipped: "Skipped", error: "Error" }[stage.state] || "Pending");
    if (stage.state === "done" || stage.state === "error") {
      marker.append(icon(stage.state === "done" ? "check" : "alert"));
    } else {
      marker.textContent = stage.state === "skipped" ? "–" : String(index + 1);
    }
    const description = node("div");
    description.append(node("strong", "", stage.label || stageLabels[stage.id]));
    if (stage.detail) description.append(node("p", "", stage.detail));
    item.append(marker, description);
    return item;
  });
  $("stages").replaceChildren(...items);
}

function placeholder(running) {
  const box = node("div", "placeholder");
  const marking = node("span", "placeholder-icon");
  marking.append(icon(running ? "history" : "file"));
  box.append(marking);
  box.append(
    node("h3", "", running ? "Checking invoice" : "Ready when you are"),
    node("p", "", running
      ? "Extracted fields and the decision will appear as checks finish."
      : "Choose a PDF or a sample invoice to review its purchase order and decision."),
  );
  return box;
}

function fact(label, value, className = "") {
  const entry = node("div", "fact " + className);
  entry.append(node("dt", "", label), node("dd", "", display(value)));
  return entry;
}

function invoiceFacts(invoice, extraction) {
  const section = node("section", "invoice-facts");
  section.dataset.testid = "invoice-facts";
  const items = node("dl", "facts-grid");
  items.append(
    fact("Vendor", invoice.vendor),
    fact("Invoice number", invoice.number),
    fact("Invoice date", invoice.date),
    fact("PO reference", invoice.po),
    fact("Subtotal", money(invoice.subtotal, invoice.currency), "numeric"),
    fact("Tax", money(invoice.tax, invoice.currency), "numeric"),
    fact(invoice.currency ? "Invoice total · " + invoice.currency : "Invoice total", money(invoice.total, invoice.currency), "numeric emphasis"),
    fact("Extraction method", extraction?.method),
  );
  section.append(node("h3", "", "Extracted invoice"), items);
  return section;
}

function matchedOrders(matches) {
  const section = node("section", "match-section");
  section.dataset.testid = "matched-orders";
  section.append(node("h3", "", matches.length === 1 ? "Purchase order evidence" : "Purchase order candidates"));
  for (const order of matches) {
    const card = node("div", "match-card");
    const heading = node("div", "match-title");
    heading.append(node("strong", "", order.id), node("span", "", order.vendor));
    const figures = node("dl");
    figures.append(
      fact("PO total", money(order.total, order.currency), "numeric"),
      fact("Prior approvals", money(order.committed, order.currency), "numeric"),
      fact("Before this run", money(order.remaining, order.currency), "numeric emphasis"),
    );
    card.append(heading, figures);
    section.append(card);
  }
  return section;
}

function decisionBox(run) {
  const decision = run.decision;
  const result = node("section", "decision-box " + run.status);
  result.dataset.testid = "run-decision";
  result.append(node("h3", "", labels[run.status]), node("p", "", decision.reason));
  if (decision.next_step) {
    const action = node("p", "next-step");
    action.append(node("strong", "", "Next step "), document.createTextNode(decision.next_step));
    result.append(action);
  }
  return result;
}

function detailsBox(label, testId, previouslyOpen) {
  const box = node("details");
  box.dataset.testid = testId;
  box.open = previouslyOpen.includes(testId);
  const summary = node("summary");
  summary.append(icon("chevron"), document.createTextNode(label));
  box.append(summary);
  return box;
}

function runDownload(run, endpoint, label) {
  const link = node("a", "button secondary");
  link.dataset.testid = endpoint + "-download";
  link.href = "/api/runs/" + encodeURIComponent(run.id) + "/" + endpoint;
  link.setAttribute("download", "");
  link.append(icon("download"), document.createTextNode(label));
  if (globalThis.invoiceDeskBrowser) {
    link.href = "#";
    link.addEventListener("click", async (event) => {
      event.preventDefault();
      try {
        await globalThis.invoiceDeskBrowser.download(run, endpoint);
      } catch (error) {
        setError(error.message);
      }
    });
  }
  return link;
}

function renderEvidence(run) {
  const evidence = $("evidence");
  const actionsAvailable = run?.status !== "running";
  if (!run || (!run.checks?.length && !run.extraction?.excerpt && !actionsAvailable)) {
    evidence.hidden = true;
    evidence.replaceChildren();
    return;
  }
  const open = [...evidence.querySelectorAll("details[open]")].map((entry) => entry.dataset.testid);
  const details = node("div", "evidence-details");
  if (run.checks?.length) {
    const checks = detailsBox("Check details", "run-check-details", open);
    const items = node("ul", "check-list");
    for (const check of run.checks) {
      const row = node("li");
      const title = node("div");
      const label = { pass: "Pass", review: "Review", blocked: "Blocked", info: "Info" }[check.outcome] || "Info";
      title.append(node("strong", "", check.label), node("span", "check-type " + check.outcome, label));
      row.append(title, node("p", "", check.detail));
      items.append(row);
    }
    checks.append(items);
    details.append(checks);
  }
  if (run.extraction?.excerpt) {
    const extraction = detailsBox("Extracted text", "extraction-details", open);
    extraction.append(node("pre", "", run.extraction.excerpt));
    details.append(extraction);
  }
  const actions = node("div", "evidence-actions");
  if (actionsAvailable) {
    actions.append(runDownload(run, "source", "Source PDF"), runDownload(run, "report", "Export JSON"));
  } else {
    actions.hidden = true;
  }
  evidence.replaceChildren(details, actions);
  evidence.hidden = false;
}

function paintRun(run) {
  const status = run?.status || "idle";
  if ($("run-status").dataset.status !== status) statusBadge(status, $("run-status"));
  $("run-title").textContent = state.viewingSaved && status !== "running" ? "Saved run" : "Live run";
  $("run-meta").hidden = !run;
  $("run-meta").textContent = run ? run.filename || run.id : "";
  renderStages(run);
  const result = $("result");
  const panels = [];
  if (run?.decision) panels.push(decisionBox(run));
  if (run?.invoice) panels.push(invoiceFacts(run.invoice, run.extraction));
  if (run?.matches?.length) panels.push(matchedOrders(run.matches));
  if (!panels.length) panels.push(placeholder(status === "running"));
  result.replaceChildren(...panels);
  renderEvidence(run);
  renderSelection();
}

async function followRun(id, running, saved = false) {
  const version = ++state.pollVersion;
  state.viewingSaved = saved;
  $("evidence").replaceChildren();
  state.run = running;
  paintRun(running);
  let last = JSON.stringify(running);
  let failures = 0;
  while (state.pollVersion === version) {
    try {
      const run = await request("/api/runs/" + encodeURIComponent(id));
      if (state.pollVersion !== version) return;
      if (failures) setError();
      failures = 0;
      const snapshot = JSON.stringify(run);
      if (snapshot !== last) {
        last = snapshot;
        state.run = run;
        paintRun(run);
      }
      if (run.status !== "running") {
        if (state.view === "history") loadHistory();
        if (state.view === "purchase-orders") loadOrders();
        return;
      }
    } catch (error) {
      if (state.pollVersion !== version) return;
      failures += 1;
      if (failures >= 4) {
        setError(error.message + " The run may still be available in Run history.");
        state.run = null;
        paintRun(null);
        return;
      }
    }
    await new Promise((resolve) => setTimeout(resolve, failures ? 750 : 250));
  }
}

const mobileLayout = matchMedia("(max-width: 940px)");

async function startRun() {
  if (!canStart(state.run)) return;
  const { sample, file, filename } = state.selection;
  state.launching = true;
  setError();
  renderSelection();
  try {
    const query = new URLSearchParams(sample ? { sample: sample.id } : { filename });
    const data = await request("/api/runs?" + query, {
      method: "POST",
      body: file || undefined,
      headers: file ? { "Content-Type": "application/pdf" } : undefined,
    });
    const following = followRun(data.id, { id: data.id, filename, status: "running" });
    if (mobileLayout.matches) $("run-title").scrollIntoView({ block: "start" });
    await following;
  } catch (error) {
    setError(error.message);
  } finally {
    state.launching = false;
    renderSelection();
  }
}

function table(columns, rows, tableClass = "") {
  const wrapper = node("div", "table-scroll");
  const result = node("table", tableClass);
  const head = node("thead");
  const heading = node("tr");
  for (const [label, className] of columns) {
    const title = node("th", className, label);
    title.scope = "col";
    heading.append(title);
  }
  head.append(heading);
  const body = node("tbody");
  body.append(...rows);
  result.append(head, body);
  wrapper.append(result);
  return wrapper;
}

function renderHistory() {
  const count = (key) => state.history.filter((run) => run.status === key).length;
  const metrics = [["Total runs", state.history.length, ""], ["Approved", count("approved"), "approved"],
    ["Needs review", count("review"), "review"], ["Duplicates", count("duplicate"), "duplicate"]];
  $("history-summary").replaceChildren(...metrics.map(([label, value, style]) => {
    const card = node("div", "metric " + style);
    card.append(node("span", "", label), node("strong", "", value));
    return card;
  }));

  const filter = $("history-filter").value;
  const visible = filter ? state.history.filter((run) => run.status === filter) : state.history;
  if (!visible.length) {
    $("history-records").replaceChildren(node("p", "records-message", filter
      ? "No runs with this status."
      : "No invoice runs yet. Start an invoice on the Review desk."));
    return;
  }

  const rows = visible.map((run) => {
    const tr = node("tr");
    tr.dataset.testid = "history-row";
    tr.dataset.status = run.status;
    const time = node("time", "", dateAndTime(run.created_at));
    time.dateTime = run.created_at;
    const name = node("td");
    name.append(node("strong", "", run.invoice?.vendor || run.filename || "Invoice"));
    if (run.invoice?.number) name.append(node("small", "table-id", run.invoice.number));
    const statusCell = node("td");
    statusCell.append(statusBadge(run.status));
    if (run.decision?.reason) statusCell.append(node("small", "", run.decision.reason));
    const action = node("button", "button secondary table-open", "View run");
    action.type = "button";
    action.dataset.testid = "history-open";
    action.setAttribute("aria-label", "View run for " + (run.invoice?.number || run.filename));
    action.addEventListener("click", () => {
      showView("desk");
      setError();
      followRun(run.id, run, true);
      $("run-title").scrollIntoView({ block: "nearest" });
    });
    const date = node("td");
    const link = node("td");
    date.append(time);
    link.append(action);
    tr.append(name, date, node("td", "table-money", money(run.invoice?.total, run.invoice?.currency)), statusCell, link);
    return tr;
  });
  $("history-records").replaceChildren(table(
    [["Invoice"], ["Run time"], ["Invoice total", "table-money"], ["Outcome"], ["Details"]], rows,
  ));
}

async function loadHistory() {
  const records = $("history-records");
  records.replaceChildren(node("p", "records-message", "Loading runs…"));
  try {
    state.history = await request("/api/runs");
    renderHistory();
  } catch (error) {
    records.replaceChildren(node("p", "records-message error", error.message));
  }
}

async function loadOrders() {
  const records = $("order-records");
  records.replaceChildren(node("p", "records-message", "Loading purchase orders…"));
  try {
    const orders = await request("/api/purchase-orders");
    if (!orders.length) {
      records.replaceChildren(node("p", "records-message", "No purchase orders are available."));
      return;
    }
    const rows = orders.map((order) => {
      const tr = node("tr");
      tr.append(
        node("td", "table-id", order.id),
        node("td", "", order.vendor),
        node("td", "", display(order.currency)),
        node("td", "table-money", money(order.total, order.currency)),
        node("td", "table-money", money(order.committed, order.currency)),
        node("td", "table-money", money(order.remaining, order.currency)),
      );
      return tr;
    });
    records.replaceChildren(table([["Purchase order"], ["Vendor"], ["Currency"], ["PO total", "table-money"],
      ["Approved", "table-money"], ["Remaining", "table-money"]], rows, "order-table"));
  } catch (error) {
    records.replaceChildren(node("p", "records-message error", error.message));
  }
}

function showView(view) {
  state.view = view;
  for (const id of Object.keys(viewLabels)) $("view-" + id).hidden = id !== view;
  document.querySelectorAll("[data-view]").forEach((button) => {
    if (button.dataset.view === view) button.setAttribute("aria-current", "page");
    else button.removeAttribute("aria-current");
  });
  $("breadcrumb").textContent = viewLabels[view];
  document.title = viewLabels[view] + " · Invoice Desk";
  window.scrollTo(0, 0);
  if (view === "history") loadHistory();
  if (view === "purchase-orders") loadOrders();
}

function bindEvents() {
  const drop = $("drop-area");
  $("file-input").addEventListener("change", (event) => chooseFile(event.target.files[0]));
  for (const eventName of ["dragenter", "dragover"]) {
    drop.addEventListener(eventName, (event) => {
      event.preventDefault();
      drop.classList.add("dragging");
    });
  }
  drop.addEventListener("dragleave", (event) => {
    if (!drop.contains(event.relatedTarget)) drop.classList.remove("dragging");
  });
  drop.addEventListener("drop", (event) => {
    event.preventDefault();
    drop.classList.remove("dragging");
    $("file-input").value = "";
    chooseFile(event.dataTransfer.files[0]);
  });
  $("clear-input").addEventListener("click", () => {
    state.selection = null;
    $("file-input").value = "";
    setError();
    renderSelection();
    $("file-input").focus();
  });
  $("run-checks").addEventListener("click", startRun);
  $("history-filter").addEventListener("change", renderHistory);
  $("refresh-history").addEventListener("click", loadHistory);
  $("refresh-orders").addEventListener("click", loadOrders);
  document.querySelectorAll("[data-view]").forEach((button) => {
    button.addEventListener("click", () => showView(button.dataset.view));
  });
}

bindEvents();
paintRun(null);
request("/api/samples").then((samples) => {
  state.samples = samples;
  renderSamples();
}).catch(() => renderSamples());
