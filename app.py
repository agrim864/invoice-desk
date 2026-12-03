"""Local Invoice Desk HTTP server and durable run ledger."""

import argparse
import csv
import json
import logging
import mimetypes
import sqlite3
import time
from concurrent.futures import ThreadPoolExecutor
from contextlib import contextmanager
from datetime import datetime, timezone
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from pathlib import Path
from urllib.parse import parse_qs, urlsplit
from uuid import uuid4

from invoice import InputReview, cents, check, decide, display, match_orders, normalize, parse_invoice, read_pdf, validate


ROOT = Path(__file__).resolve().parent
MAX_PDF_BYTES = 8 * 1024 * 1024
STAGES = (
    ("received", "Receive PDF", "Checking the uploaded file."),
    ("extracted", "Extract invoice", "Reading the PDF text or running local OCR."),
    ("validated", "Validate fields", "Checking required fields and invoice arithmetic."),
    ("matched", "Match purchase order", "Looking up the PO and its current balance."),
    ("decision", "Record decision", "Applying policy and writing the audit record."),
)
SAMPLES = json.loads((ROOT / "samples" / "catalog.json").read_text(encoding="utf-8"))


class Ledger:
    def __init__(self, directory, stage_seconds):
        self.directory = directory
        self.documents = directory / "documents"
        self.documents.mkdir(parents=True, exist_ok=True)
        self.file = directory / "ledger.sqlite3"
        self.stage_seconds = stage_seconds
        self.executor = ThreadPoolExecutor(max_workers=4)
        with (ROOT / "purchase-orders.csv").open(newline="", encoding="utf-8") as source:
            self.orders = list(csv.DictReader(source))
        with self.connect() as db:
            db.execute("PRAGMA journal_mode = WAL")
            db.executescript("""
                CREATE TABLE IF NOT EXISTS runs (
                    id TEXT PRIMARY KEY,
                    created_at TEXT NOT NULL,
                    payload TEXT NOT NULL
                );
                CREATE TABLE IF NOT EXISTS approvals (
                    invoice_key TEXT PRIMARY KEY,
                    po TEXT NOT NULL,
                    total INTEGER NOT NULL CHECK(total > 0),
                    run_id TEXT NOT NULL UNIQUE REFERENCES runs(id)
                );
                CREATE INDEX IF NOT EXISTS approvals_po ON approvals(po);
            """)
            for row in db.execute("SELECT payload FROM runs WHERE json_extract(payload, '$.status') = 'running'"):
                run = json.loads(row[0])
                self.fail(run, db, "Run was interrupted before a decision was saved.", "interrupted")

    @contextmanager
    def connect(self):
        connection = sqlite3.connect(self.file, timeout=10)
        try:
            with connection:
                yield connection
        finally:
            connection.close()

    def source(self, run_id):
        return self.documents / f"{run_id}.pdf"

    def commit_run(self, run, db=None):
        record = (run["id"], run["created_at"], json.dumps(run, ensure_ascii=False))
        statement = "INSERT INTO runs VALUES (?, ?, ?) ON CONFLICT(id) DO UPDATE SET payload = excluded.payload"
        if db is not None:
            db.execute(statement, record)
        else:
            with self.connect() as connection:
                connection.execute(statement, record)

    def get_run(self, run_id):
        with self.connect() as db:
            row = db.execute("SELECT payload FROM runs WHERE id = ?", (run_id,)).fetchone()
        return json.loads(row[0]) if row else None

    def history(self):
        with self.connect() as db:
            return [json.loads(row[0]) for row in db.execute("SELECT payload FROM runs ORDER BY created_at DESC")]

    def purchase_orders(self, db=None):
        if db is None:
            with self.connect() as connection:
                return self.purchase_orders(connection)
        used = dict(db.execute("SELECT po, SUM(total) FROM approvals GROUP BY po"))
        return [
            {**order, "committed": display(used.get(order["id"], 0)),
             "remaining": display(cents(order["total"]) - used.get(order["id"], 0))}
            for order in self.orders
        ]

    def start(self, name, content):
        run_id = uuid4().hex[:12]
        run = {
            "id": run_id, "filename": name, "created_at": datetime.now(timezone.utc).isoformat(),
            "status": "running", "invoice": None, "extraction": None, "decision": None, "matches": [], "checks": [],
            "stages": [{"id": key, "label": label, "state": "pending", "detail": ""} for key, label, _ in STAGES],
        }
        self.source(run_id).write_bytes(content)
        self.commit_run(run)
        self.executor.submit(self.process, run)
        return run_id

    def active(self, run, stage):
        run["stages"][stage].update(state="active", detail=STAGES[stage][2])
        self.commit_run(run)
        time.sleep(self.stage_seconds)

    def complete(self, run, stage, detail, db=None):
        run["stages"][stage].update(state="done", detail=detail)
        self.commit_run(run, db)

    def fail(self, run, db, reason, code):
        for stage in run["stages"]:
            if stage["state"] == "active":
                stage.update(state="error", detail=reason)
            elif stage["state"] == "pending":
                stage.update(state="skipped", detail="Run stopped before this step.")
        run["status"] = "error"
        run["decision"] = {"code": code, "reason": reason, "next_step": "Retry the PDF after checking the local service."}
        self.commit_run(run, db)

    def process(self, run):
        try:
            self.active(run, 0)
            self.complete(run, 0, f"Stored {run['filename']} for the audit trail.")
            self.active(run, 1)
            try:
                extracted_text, method = read_pdf(self.source(run["id"]))
            except InputReview as exc:
                self.review_input(run, exc)
                return
            invoice, problems = parse_invoice(extracted_text)
            run["invoice"] = invoice
            run["extraction"] = {"method": method, "excerpt": extracted_text[:3600].strip()}
            count = sum(value is not None for value in invoice.values())
            self.complete(run, 1, f"{method} recovered {count} of {len(invoice)} tracked fields.")
            self.active(run, 2)
            run["checks"], problems = validate(invoice, problems)
            self.complete(run, 2, "Validation found issues." if problems else "Required fields and arithmetic checked.")
            self.active(run, 3)
            run["matches"] = match_orders(invoice, self.purchase_orders())
            count = len(run["matches"])
            self.complete(run, 3, f"{count} candidate purchase order{'s' if count != 1 else ''} found.")
            self.active(run, 4)
            self.finalize(run, invoice, problems, method)
        except Exception:
            logging.exception("Run %s failed", run["id"])
            self.fail(run, None, "The workflow could not finish this run.", "system_error")

    def review_input(self, run, error):
        run["stages"][1].update(state="error", detail=str(error))
        for stage in run["stages"][2:4]:
            stage.update(state="skipped", detail="A usable PDF is needed for this check.")
        run["checks"] = [check("Document extraction", "review", str(error))]
        self.active(run, 4)
        run["status"] = "review"
        next_step = "Provide an unlocked, readable PDF, then run the checks again."
        if error.code == "ocr_unavailable":
            next_step = "Enable local English Tesseract OCR or provide a searchable PDF, then run the checks again."
        run["decision"] = {"code": error.code, "reason": str(error),
                           "next_step": next_step}
        self.complete(run, 4, "Routed to manual review.")

    def finalize(self, run, invoice, problems, method):
        key = f"{normalize(invoice['vendor'])}:{normalize(invoice['number'])}" if invoice["vendor"] and invoice["number"] else None
        with self.connect() as db:
            # Hold the write lock through the balance read and approval insert.
            db.execute("BEGIN IMMEDIATE")
            row = db.execute("SELECT run_id FROM approvals WHERE invoice_key = ?", (key,)).fetchone()
            run["matches"] = match_orders(invoice, self.purchase_orders(db))
            status, decision, checks = decide(invoice, problems, run["matches"], row[0] if row else None, method)
            if status == "approved":
                db.execute("INSERT INTO approvals VALUES (?, ?, ?, ?)",
                           (key, invoice["po"], cents(invoice["total"]), run["id"]))
            run["status"] = status
            run["decision"] = decision
            run["checks"].extend(checks)
            self.complete(run, 4, "Decision and audit evidence saved.", db)


class Handler(BaseHTTPRequestHandler):
    def output(self, code, content, media_type, download=None):
        self.send_response(code)
        self.send_header("Content-Type", media_type)
        self.send_header("Content-Length", str(len(content)))
        self.send_header("Cache-Control", "no-store")
        self.send_header("X-Content-Type-Options", "nosniff")
        if download:
            self.send_header("Content-Disposition", f'attachment; filename="{download}"')
        self.end_headers()
        self.wfile.write(content)

    def json(self, code, value, download=None):
        indent = 2 if download else None
        self.output(code, json.dumps(value, ensure_ascii=False, indent=indent).encode(), "application/json; charset=utf-8", download)

    def file(self, path, download=None):
        if not path.is_file():
            return self.json(404, {"error": "File not found."})
        self.output(200, path.read_bytes(), mimetypes.guess_type(path)[0] or "application/octet-stream", download)

    def is_local_request(self):
        host = self.headers.get("Host", "")
        local_hosts = {f"localhost:{self.server.server_port}", f"127.0.0.1:{self.server.server_port}"}
        origin = self.headers.get("Origin")
        return host in local_hosts and (origin is None or origin == f"http://{host}")

    def do_GET(self):
        if not self.is_local_request():
            return self.json(403, {"error": "Open Invoice Desk through its local address."})
        path = urlsplit(self.path).path
        ledger = self.server.ledger
        assets = {"/": "index.html", "/app.js": "app.js", "/styles.css": "styles.css"}
        if path in assets:
            return self.file(ROOT / "web" / assets[path])
        if path == "/api/samples":
            return self.json(200, SAMPLES)
        if path.startswith("/sample/"):
            sample = next((sample for sample in SAMPLES if sample["id"] == path.removeprefix("/sample/")), None)
            if sample:
                return self.file(ROOT / "samples" / sample["filename"], sample["filename"])
        if path == "/api/purchase-orders":
            return self.json(200, ledger.purchase_orders())
        if path == "/api/runs":
            return self.json(200, ledger.history())
        if path.startswith("/api/runs/"):
            run_id, _, action = path.removeprefix("/api/runs/").partition("/")
            run = ledger.get_run(run_id)
            if run and action == "report":
                return self.json(200, run, f"invoice-run-{run_id}.json")
            if run and action == "source":
                return self.file(ledger.source(run_id), f"invoice-{run_id}.pdf")
            if run and not action:
                return self.json(200, run)
        self.json(404, {"error": "Page or run not found."})

    def do_POST(self):
        if not self.is_local_request():
            return self.json(403, {"error": "Open Invoice Desk through its local address."})
        url = urlsplit(self.path)
        if url.path != "/api/runs":
            return self.json(404, {"error": "Route not found."})
        query = parse_qs(url.query)
        if "sample" in query:
            sample = next((sample for sample in SAMPLES if sample["id"] == query["sample"][0]), None)
            if sample is None:
                return self.json(404, {"error": "Sample not found."})
            filename = sample["filename"]
            content = (ROOT / "samples" / filename).read_bytes()
        else:
            try:
                size = int(self.headers.get("Content-Length", "0"))
            except ValueError:
                return self.json(400, {"error": "The upload length is invalid."})
            if not 0 < size <= MAX_PDF_BYTES:
                return self.json(400, {"error": "Choose a PDF up to 8 MB."})
            filename = Path(query.get("filename", ["invoice.pdf"])[0].replace("\\", "/")).name[:150]
            content = self.rfile.read(size)
        if not content.startswith(b"%PDF-"):
            return self.json(400, {"error": "Choose a valid PDF file."})
        return self.json(202, {"id": self.server.ledger.start(filename, content)})


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--port", type=int, default=8772)
    parser.add_argument("--data-dir", type=Path, default=ROOT / "data" / "live")
    parser.add_argument("--stage-seconds", type=float, default=1.25,
                        help="Minimum time each active stage stays visible (default: 1.25 seconds).")
    args = parser.parse_args()
    if not 0 <= args.stage_seconds <= 10:
        parser.error("--stage-seconds must be between 0 and 10")
    logging.basicConfig(level=logging.INFO)
    with ThreadingHTTPServer(("127.0.0.1", args.port), Handler) as server:
        server.ledger = Ledger(args.data_dir, args.stage_seconds)
        print(f"Invoice Desk is ready at http://localhost:{server.server_port}", flush=True)
        try:
            server.serve_forever()
        except KeyboardInterrupt:
            pass
        finally:
            server.ledger.executor.shutdown()


if __name__ == "__main__":
    main()
