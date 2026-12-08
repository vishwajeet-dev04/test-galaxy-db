"""Parse / build Quota Roster Excel (import + live roster export)."""

from __future__ import annotations

from io import BytesIO
from typing import Any

from openpyxl import Workbook, load_workbook
from openpyxl.styles import Font
from openpyxl.utils import get_column_letter

HEADER_ALIASES = {
    # Legacy Finance T1 headers (still accepted on import)
    "canonical name": "name",
    "canonical_name": "name",
    "employee initial": "initial",
    "division": "division",
    "reporting manager": "reporting_manager",
    "role type": "type",
    "quota type": "quota_type",
    "q1 quota cr": "q1_quota",
    "q2 quota cr": "q2_quota",
    "h1 quota cr": "h1_quota",
    "q3 quota cr": "q3_quota",
    "q4 quota cr": "q4_quota",
    "h2 quota cr": "h2_quota",
    "annual quota cr": "annual_quota",
    "bl h1 quota cr": "bl_h1_quota",
    "bl annual quota cr": "bl_annual_quota",
    "notes": "notes",
    # Admin Quota Roster export headers
    "name": "name",
    "rtm/bu": "division",
    "rtm bu": "division",
    "reports to": "reporting_manager",
    "type": "type",
    "q1 cr": "q1_quota",
    "q2 cr": "q2_quota",
    "h1 cr": "h1_quota",
    "q3 cr": "q3_quota",
    "q4 cr": "q4_quota",
    "h2 cr": "h2_quota",
    "annual cr": "annual_quota",
}

# Dedicated Quota Roster layout (matches Admin UI language + ₹ Cr).
QUOTA_ROSTER_EXPORT_HEADERS = [
    "Name",
    "RTM/BU",
    "Reports to",
    "Type",
    "Q1 ₹Cr",
    "Q2 ₹Cr",
    "H1 ₹Cr",
    "Q3 ₹Cr",
    "Q4 ₹Cr",
    "H2 ₹Cr",
    "Annual ₹Cr",
]

_COLUMN_WIDTHS = [22, 12, 22, 12, 10, 10, 10, 10, 10, 10, 12]

RTM_DIVISIONS = ["S1", "S2", "CB", "GB", "South", "DataCentre", "GeoX"]


def _norm_header(value: Any) -> str:
    text = str(value or "").replace("\n", " ").replace("₹", " ")
    return " ".join(text.lower().split())


def _num(value: Any) -> float | None:
    if value is None or value == "":
        return None
    if isinstance(value, (int, float)):
        return float(value)
    text = str(value).strip().replace(",", "").replace("₹", "")
    if not text or text in ("—", "-", "NA", "n/a"):
        return None
    try:
        return float(text)
    except ValueError:
        return None


def parse_t1_workbook(content: bytes) -> list[dict[str, Any]]:
    """Return roster rows from Quota Roster / T1 sheet (or first sheet with name+division)."""
    wb = load_workbook(BytesIO(content), data_only=True, read_only=False)
    sheet = None
    for name in wb.sheetnames:
        lower = name.lower()
        if lower.startswith("t1") or "quota roster" in lower:
            sheet = wb[name]
            break
    if sheet is None:
        sheet = wb[wb.sheetnames[0]]

    header_row = None
    colmap: dict[int, str] = {}
    for r in range(1, min(sheet.max_row or 1, 20) + 1):
        found: dict[int, str] = {}
        for c in range(1, min(sheet.max_column or 1, 24) + 1):
            key = HEADER_ALIASES.get(_norm_header(sheet.cell(r, c).value))
            if key:
                found[c] = key
        if "name" in found.values() and "division" in found.values():
            header_row = r
            colmap = found
            break
    if header_row is None:
        raise ValueError(
            "Could not find the Quota Roster header row. Expected columns like "
            "'Name', 'RTM/BU', 'Q1 ₹Cr' (or legacy 'Canonical Name', 'Division')."
        )

    people: list[dict[str, Any]] = []
    seen: set[str] = set()
    for r in range(header_row + 1, (sheet.max_row or header_row) + 1):
        raw: dict[str, Any] = {}
        for c, key in colmap.items():
            raw[key] = sheet.cell(r, c).value
        name = " ".join(str(raw.get("name") or "").split())
        if not name or name.lower() in ("canonical", "canonical name", "name"):
            continue
        if name in seen:
            continue
        seen.add(name)
        division = str(raw.get("division") or "").strip()
        if division not in RTM_DIVISIONS:
            # Keep the row but only accept known RTMs; blank if unknown
            division = division if division in RTM_DIVISIONS else (division or "")
        role = str(raw.get("type") or "IC").strip() or "IC"
        people.append({
            "name": name,
            "division": division,
            "type": role,
            "reporting_manager": " ".join(str(raw.get("reporting_manager") or "").split()) or None,
            "q1_quota": _num(raw.get("q1_quota")) or 0,
            "q2_quota": _num(raw.get("q2_quota")) or 0,
            "q3_quota": _num(raw.get("q3_quota")) or 0,
            "q4_quota": _num(raw.get("q4_quota")) or 0,
            "h1_quota": _num(raw.get("h1_quota")),
            "h2_quota": _num(raw.get("h2_quota")) or 0,
            "annual_quota": _num(raw.get("annual_quota")),
        })
    wb.close()
    if not people:
        raise ValueError("Quota Roster sheet has a header but no roster rows")
    return people


def _quota_cell(value: Any) -> float:
    n = _num(value)
    return float(n) if n is not None else 0.0


def build_quota_roster_workbook(people: list[dict[str, Any]]) -> bytes:
    """Build a single-sheet Quota Roster workbook from live roster rows (amounts in ₹ Cr)."""
    wb = Workbook()
    ws = wb.active
    ws.title = "Quota Roster"
    ws.append(list(QUOTA_ROSTER_EXPORT_HEADERS))

    for cell in ws[1]:
        cell.font = Font(bold=True)
    ws.freeze_panes = "A2"
    for idx, width in enumerate(_COLUMN_WIDTHS, start=1):
        ws.column_dimensions[get_column_letter(idx)].width = width

    rows = sorted(
        (p for p in people if isinstance(p, dict) and str(p.get("name") or "").strip()),
        key=lambda p: str(p.get("name") or "").lower(),
    )
    for person in rows:
        ws.append(
            [
                " ".join(str(person.get("name") or "").split()),
                str(person.get("division") or "").strip(),
                " ".join(str(person.get("reporting_manager") or "").split()) or None,
                str(person.get("type") or "IC").strip() or "IC",
                _quota_cell(person.get("q1_quota")),
                _quota_cell(person.get("q2_quota")),
                _quota_cell(person.get("h1_quota")),
                _quota_cell(person.get("q3_quota")),
                _quota_cell(person.get("q4_quota")),
                _quota_cell(person.get("h2_quota")),
                _quota_cell(person.get("annual_quota")),
            ]
        )

    buf = BytesIO()
    wb.save(buf)
    wb.close()
    return buf.getvalue()


def build_t1_workbook(people: list[dict[str, Any]]) -> bytes:
    """Alias for callers that still use the old name."""
    return build_quota_roster_workbook(people)
