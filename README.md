# Invoice Desk

Invoice Desk is a local accounts-payable workflow for the PS-1 case study. It reads an invoice PDF, checks it against a purchase order register, and saves an approval, review, or duplicate decision with the source PDF and audit evidence.

## Hosted demo

- [Open Invoice Desk](https://agrim864.github.io/invoice-desk/)
- [Watch the five-minute demo](https://agrim864.github.io/invoice-desk/demo/)

The hosted app processes both searchable PDFs and scans in your browser. Its purchase order balances, original PDFs, and run history are stored in that browser's workspace. The hosted app and the Python server use the same validation and decision rules. To build the GitHub Pages version locally, run `npm ci --ignore-scripts` and `npm run build` with Node 24, then serve `dist/` over HTTP. The Pages workflow publishes pushes to `main`.

## Run locally

Invoice Desk uses Python 3.10 or later. Install its PDF reader, then start the app.

```powershell
python -m pip install -r requirements.txt
python app.py
```

Open [Invoice Desk](http://localhost:8772). For image-only PDFs, install English-language Tesseract and make sure `tesseract --list-langs` lists `eng`. OCR and the ledger run on your machine.

The default ledger is stored in `data/live`. Use an unused directory for a fresh demo ledger. Run one server per data directory.

```powershell
python app.py --port 8780 --data-dir "$env:TEMP/invoice-desk-rehearsal"
```

## Rehearse the demo

Use the **Review desk** to upload a PDF or pick a sample and select **Run checks**. Open **Run history** to revisit the source or export the decision as JSON. **Purchase orders** shows each order's total, approved spend, and available balance.

| Run | Input | Expected outcome |
| --- | --- | --- |
| 1 | Exact match, or upload `samples/Harbor-AV-1042.pdf` | Approves $648.00 against PO-2104 and uses its available balance. |
| 2 | Partial billing | Approves $780.00 against PO-3108 and leaves $520.00. |
| 3 | Balance overrun | Routes the second Fieldline bill to review because $600.00 exceeds the available balance by $80.00. |
| 4 | Duplicate invoice | Blocks the renamed Harbor PDF and identifies the earlier approved run in the check evidence. |
| 5 | Scanned invoice | Reads the Westbridge image with OCR and asks for visual confirmation of the extracted fields. |
| 6 | Missing PO | Lists two Northstar candidate POs and requests an explicit reference. |

Use a fresh ledger for this sequence. The overrun and duplicate rely on the earlier approvals.

## Decision policy

- An approval requires the vendor, invoice number, invoice date, explicit currency, subtotal, tax, total, and a purchase order reference. The invoice must balance to the cent and its vendor and currency must match the PO register.
- The workflow screens for an earlier approval with the same normalized vendor and invoice number. SQLite serializes the balance check and any new commitment, so concurrent approvals use the latest available amount.
- An unreadable or password-protected document, missing OCR, incomplete fields, conflicting data, or OCR-derived fields go to manual review. A review decision includes the next action for the AP operator.
- The prototype reads common labeled invoice layouts in English, checks header totals rather than individual line items, and uses a sample CSV purchase order register. Approval records an internal commitment and leaves payment with the finance team.

The demo is a five-minute recording of the app using fictional invoices, with synthetic narration and burned-in English subtitles. The separate SRT contains the same subtitles.
