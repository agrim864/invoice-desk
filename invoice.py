"""PDF extraction and invoice policy. Amounts are integer cents inside the policy."""

import re
import shutil
import subprocess
from datetime import date, datetime
from decimal import Decimal


MONEY = r"(?:\d{1,3}(?:,\d{3})+|\d+)\.\d{2}"
CURRENCIES = r"USD|EUR|GBP|CAD|INR|AUD"
DATE_FORMATS = ("%Y-%m-%d", "%b %d, %Y", "%B %d, %Y", "%d %b %Y", "%d %B %Y")


class InputReview(Exception):
    def __init__(self, code, message):
        super().__init__(message)
        self.code = code


def read_pdf(path):
    import fitz

    pages = []
    used_ocr = False
    used_text = False
    tesseract = shutil.which("tesseract")
    try:
        document = fitz.open(path, filetype="pdf")
    except fitz.FileDataError as exc:
        raise InputReview("unreadable_pdf", "The PDF could not be opened.") from exc
    with document:
        if document.needs_pass:
            raise InputReview("locked_pdf", "The PDF requires a password.")
        if not 1 <= len(document) <= 15:
            raise InputReview("page_limit", "The PDF must contain between 1 and 15 pages.")
        for page in document:
            content = page.get_text(sort=True)
            if len(re.findall(r"[A-Za-z0-9]", content)) >= 35:
                pages.append(content)
                used_text = True
                continue
            if not tesseract:
                raise InputReview("ocr_unavailable", "A page has no usable text layer and local OCR is unavailable.")
            scale = min(2.8, 3000 / max(page.rect.width, page.rect.height))
            image = page.get_pixmap(matrix=fitz.Matrix(scale, scale), colorspace=fitz.csGRAY, alpha=False)
            try:
                result = subprocess.run(
                    [tesseract, "stdin", "stdout", "-l", "eng", "--psm", "6"],
                    input=image.tobytes("png"), capture_output=True, check=True, timeout=20,
                )
            except (OSError, subprocess.SubprocessError) as exc:
                raise InputReview("ocr_failed", "Local OCR could not read this PDF.") from exc
            scanned = result.stdout.decode("utf-8", errors="replace")
            if len(re.findall(r"[A-Za-z0-9]", scanned)) < 35:
                raise InputReview("scan_unreadable", "A scanned page returned too little readable text.")
            pages.append(scanned)
            used_ocr = True
    method = "PDF text + OCR" if used_ocr and used_text else "OCR" if used_ocr else "PDF text"
    return "\n".join(pages), method


def normalize(value):
    return re.sub(r"[^a-z0-9]", "", value.casefold())


def cents(amount):
    return int(Decimal(amount) * 100)


def display(cents_value):
    return f"{Decimal(cents_value) / 100:.2f}"


def money_label(cents_value, currency):
    return f"{currency} {Decimal(cents_value) / 100:,.2f}"


def parse_invoice(text):
    text = "\n".join(text.splitlines())
    text = text.replace("—", "-").replace("–", "-").replace(" ", " ")
    invoice = dict.fromkeys(("vendor", "number", "date", "po", "currency", "subtotal", "tax", "total"))
    problems = []

    def field(name, labels, value, convert=lambda raw: raw.strip(), identity=lambda raw: raw):
        label = rf"^[ \t]*(?:{labels})(?:[ \t]*[:#=][ \t]*|[ \t]+)"
        pattern = label + rf"({value})[ \t]*$"
        matches = re.findall(pattern, text, re.I | re.M)
        if len(matches) < len(re.findall(label, text, re.I | re.M)):
            problems.append(f"Unrecognized {name} format.")
        try:
            values = {identity(convert(raw)): convert(raw) for raw in matches}
        except ValueError:
            problems.append(f"Unrecognized {name} format.")
            return
        if len(values) == 1:
            invoice[name] = next(iter(values.values()))
        elif values:
            problems.append(f"Conflicting {name} values.")

    def parse_date(raw):
        for format_string in DATE_FORMATS:
            try:
                return datetime.strptime(raw.strip(), format_string).date().isoformat()
            except ValueError:
                continue
        raise ValueError(raw)

    field("vendor", r"vendor(?: name)?|supplier(?: name)?|sold by|from", r"[^\n]{2,100}", identity=normalize)
    field("number", r"invoice[ \t]*(?:no\.?|number|id)|invoice[ \t]*(?=#)", r"[A-Z0-9][A-Z0-9 ./_-]{0,54}", identity=normalize)
    field("date", r"invoice date|issue date|date issued", r"[^\n]{6,32}", parse_date)
    field("po", r"purchase order(?: ref(?:erence)?| number)?|p\.?o\.?(?: ref(?:erence)?| number)?",
          r"(?:PO[ -]?)?\d{4,10}", lambda raw: "PO-" + re.search(r"\d+", raw)[0])
    currency_values = set(re.findall(rf"(?im)^[ \t]*currency[ \t]*:[ \t]*({CURRENCIES})[ \t]*$", text.upper()))
    for name, labels in (
        ("subtotal", r"sub[ -]?total|net amount"),
        ("tax", r"(?:sales )?tax|vat|gst"),
        ("total", r"invoice total|grand total|total due|total payable|amount due|total"),
    ):
        prefix = rf"(?im)^[ \t]*(?:{labels})(?:[ \t]*[:=][ \t]*|[ \t]+)"
        pattern = rf"{prefix}(?:({CURRENCIES})[ \t]*)?\$?[ \t]*({MONEY})(?:[ \t]*({CURRENCIES}))?[ \t]*$"
        matches = re.findall(pattern, text)
        if len(matches) < len(re.findall(prefix, text)):
            problems.append(f"Unrecognized {name} format.")
        parsed = {display(cents(raw.replace(",", ""))) for _, raw, _ in matches}
        if len(parsed) == 1:
            invoice[name] = next(iter(parsed))
        elif parsed:
            problems.append(f"Conflicting {name} values.")
        currency_values.update(value.upper() for before, _, after in matches for value in (before, after) if value)
    if len(currency_values) == 1:
        invoice["currency"] = currency_values.pop()
    elif currency_values:
        problems.append("Conflicting currency values.")
    return invoice, list(dict.fromkeys(problems))


def check(label, outcome, detail):
    return {"label": label, "outcome": outcome, "detail": detail}


def validate(invoice, problems):
    required = {"vendor": "vendor", "number": "invoice number", "date": "invoice date",
                "currency": "explicit currency", "subtotal": "subtotal", "tax": "tax", "total": "invoice total"}
    missing = [label for field, label in required.items() if not invoice[field]]
    if missing:
        problems.append("Missing " + ", ".join(missing) + ".")
    if invoice["date"] and date.fromisoformat(invoice["date"]) > date.today():
        problems.append("The invoice date is in the future.")
    identity = check("Required fields", "review" if problems else "pass",
                     " ".join(problems) if problems else "Vendor, invoice number, date, currency and amounts are present.")
    if any(invoice[name] is None for name in ("subtotal", "tax", "total")):
        arithmetic = check("Invoice arithmetic", "review", "Subtotal, tax and total are all required.")
    elif cents(invoice["subtotal"]) + cents(invoice["tax"]) == cents(invoice["total"]) > 0:
        arithmetic = check("Invoice arithmetic", "pass", "Subtotal plus tax equals the invoice total.")
    else:
        problems.append("The total must be positive and equal subtotal plus tax.")
        arithmetic = check("Invoice arithmetic", "review", problems[-1])
    return [identity, arithmetic], problems


def match_orders(invoice, orders):
    if invoice["po"]:
        return [order for order in orders if order["id"] == invoice["po"]]
    vendor = normalize(invoice["vendor"] or "")
    return [order for order in orders if normalize(order["vendor"]) == vendor]


def decide(invoice, problems, candidates, previous, method):
    checks = []

    def finish(status, code, reason, next_step):
        return status, {"code": code, "reason": reason, "next_step": next_step}, checks

    if previous:
        checks.append(check("Duplicate screening", "blocked", f"Approved run {previous} has the same vendor and invoice number."))
        return finish("duplicate", "duplicate_invoice", "An approved run already uses this vendor and invoice number.",
                      "Compare the source PDF with the earlier run before taking any payment action.")
    checks.append(check("Duplicate screening", "pass" if invoice["vendor"] and invoice["number"] else "info",
                        "No approved run uses this vendor and invoice number." if invoice["vendor"] and invoice["number"]
                        else "A vendor and invoice number are needed to screen for duplicates."))
    if problems:
        return finish("review", "invalid_fields", " ".join(problems),
                      "Verify the invoice fields or request a corrected PDF, then run it again.")
    if not invoice["po"]:
        checks.append(check("Purchase order", "review", f"{len(candidates)} candidate POs for this vendor."))
        reason = {0: "The invoice has no PO reference and the vendor has no matching PO.",
                  1: "The invoice has no PO reference. One candidate PO was found for this vendor."}.get(
                      len(candidates), f"The invoice has no PO reference. {len(candidates)} candidate POs were found for this vendor.")
        return finish("review", "missing_po", reason, "Confirm the intended PO and obtain an invoice that references it.")
    if not candidates:
        checks.append(check("Purchase order", "review", f"{invoice['po']} is absent from the PO register."))
        return finish("review", "unknown_po", f"{invoice['po']} does not exist in the PO register.",
                      "Confirm the PO number with procurement.")
    order = candidates[0]
    if normalize(order["vendor"]) != normalize(invoice["vendor"]) or order["currency"] != invoice["currency"]:
        checks.append(check("Purchase order", "review", "Vendor or currency differs from the PO register."))
        return finish("review", "po_mismatch", "The invoice vendor or currency differs from the referenced PO.",
                      "Compare the invoice with the purchase order and verify the vendor and currency.")
    checks.append(check("Purchase order", "pass", f"{order['id']} matches the invoice vendor and currency."))
    remaining = cents(order["remaining"])
    total = cents(invoice["total"])
    if total > remaining:
        excess = money_label(total - remaining, order["currency"])
        checks.append(check("Available PO balance", "review", f"The invoice is {excess} above the remaining balance."))
        return finish("review", "po_overrun", f"The invoice exceeds the remaining PO balance by {excess}.",
                      "Confirm the approved spend with procurement before allowing this invoice through.")
    checks.append(check("Available PO balance", "pass",
                        f"{money_label(remaining, order['currency'])} available before this invoice."))
    if "OCR" in method:
        checks.append(check("Extraction confidence", "review", "Amounts and identifiers were read by OCR."))
        return finish("review", "ocr_confirmation", "The scanned invoice passed the numeric checks and requires visual confirmation.",
                      "Compare the extracted fields with the original scan before approving.")
    remainder = remaining - total
    reason = "Vendor, currency and total match the PO. This invoice uses the remaining balance."
    if remainder:
        reason = f"The invoice fits the PO as a partial bill. {money_label(remainder, order['currency'])} remains after approval."
    return finish("approved", "matched", reason, "Move the invoice to the AP approval queue with this audit record.")
