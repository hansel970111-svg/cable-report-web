"""Shared PDF page layout, font, geometry, and save helpers."""

import os
import re
import sys
import weakref

import fitz

from pdf_engine.cid import (
    _fix_f2_cmap_for_dates,
    replace_dates_in_tj_format,
    replace_times_in_page_stream,
)
from pdf_engine.resources import (
    CALIBRI_BOLD_FONT,
    CALIBRI_REGULAR_FONT,
    EMBED_INSERT_FONTS,
    FONT_DIR,
)


CARLITO_REGULAR = os.path.join(FONT_DIR, 'calibri.ttf')
CARLITO_BOLD = os.path.join(FONT_DIR, 'calibri_bold.ttf')

#
FONT_NAME_MAP = {
    'helv': 'Helvetica',
    'hebo': 'Helvetica-Bold',
    'calibri': 'calibri-regular',  #  Calibri
    'calibri-bold': 'calibri-bold',  #  Calibri Bold
}

# ,
FONT_SIZE_FACTOR = 1.0
DEFAULT_FONT_SIZE = 8.0
_DOC_FONT_CACHE = weakref.WeakKeyDictionary()
_TEXTWRITER_FONT_CACHE = {}

_ROW_IMAGE_FIRST_RECTS = {
    "cat5e": (
        fitz.Rect(13.000, 108.266, 25.000, 120.266),
        fitz.Rect(271.000, 109.766, 283.000, 121.766),
        fitz.Rect(386.362, 110.109, 398.362, 122.109),
    ),
    "mpo": (
        fitz.Rect(13.000, 86.500, 25.000, 98.500),
        fitz.Rect(170.777, 88.000, 182.777, 100.000),
    ),
}
_ROW_IMAGE_COLUMN_CENTERS = {
    "cat5e": (19.0, 277.0, 392.2),
    "mpo": (19.0, 176.8),
}
_RESULT_ICON_FIRST_RECTS = {
    "cat5e": _ROW_IMAGE_FIRST_RECTS["cat5e"][1],
    "mpo": _ROW_IMAGE_FIRST_RECTS["mpo"][1],
    "lc": fitz.Rect(162.109, 109.766, 174.109, 121.766),
}
_RESULT_ICON_ROW_PITCH = 15.0
# Geometry and colors match the 128 px FAIL status icon used by Softing reports.
_FAIL_ICON_RED = (236 / 255, 28 / 255, 36 / 255)
_FAIL_ICON_RING_GRAY = (208 / 255, 210 / 255, 211 / 255)
_FAIL_ICON_OUTER_RADIUS = 5.9
_FAIL_ICON_INNER_RADIUS = 5.0
_FAIL_ICON_CROSS_OFFSET = 1.45
_FAIL_ICON_CROSS_WIDTH = 0.9
_FAIL_ICON_CROSS_Y_OFFSET = -0.15

def save_pdf_compact(doc, output_path):
    """Save a generated report with lossless PDF cleanup/compression."""
    try:
        doc.subset_fonts()
    except Exception:
        print("[WARN] Font subsetting skipped", file=sys.stderr)

    try:
        doc.save(
            output_path,
            garbage=4,
            deflate=True,
            encryption=fitz.PDF_ENCRYPT_NONE,
        )
    except TypeError:
        # Older PyMuPDF builds may not support every save option; keep a safe
        # fallback so packaged desktop builds still produce a readable PDF.
        doc.save(output_path, encryption=fitz.PDF_ENCRYPT_NONE)


def _ensure_page_font(page, fontfile, fontname):
    doc = page.parent
    try:
        cache = _DOC_FONT_CACHE.setdefault(doc, set())
    except TypeError:
        if any(font[4] == fontname for font in page.get_fonts(full=False)):
            return
        page.insert_font(fontfile=fontfile, fontname=fontname)
        return

    key = (page.xref, fontname)
    if key not in cache:
        page.insert_font(fontfile=fontfile, fontname=fontname)
        cache.add(key)


def _draw_clear_rect(page, rect):
    page.draw_rect(fitz.Rect(rect), color=(1, 1, 1), fill=(1, 1, 1), width=0)


def _draw_clear_rects(page, rects):
    rects = list(rects)
    if not rects:
        return
    if len(rects) == 1:
        _draw_clear_rect(page, rects[0])
        return

    try:
        shape = page.new_shape()
        for rect in rects:
            shape.draw_rect(fitz.Rect(rect))
        shape.finish(color=(1, 1, 1), fill=(1, 1, 1), width=0)
        shape.commit()
    except Exception:
        for rect in rects:
            _draw_clear_rect(page, rect)


def _remove_template_text(page, rects):
    """Permanently remove template text while preserving images and line art."""
    rects = [fitz.Rect(rect) & page.rect for rect in rects]
    rects = [rect for rect in rects if not rect.is_empty and not rect.is_infinite]
    if not rects:
        return

    for rect in rects:
        # Template fonts have vertically overlapping bounding boxes between the
        # header and first data row. Redacting through the interior of a short
        # field still removes the whole target glyph, without touching an
        # adjacent line whose bounding box only overlaps the field edge.
        text_rect = fitz.Rect(rect)
        if 4.0 < text_rect.height <= 20.0:
            inset = min(2.0, (text_rect.height - 2.0) / 2.0)
            text_rect.y0 += inset
            text_rect.y1 -= inset
        page.add_redact_annot(text_rect, fill=None, cross_out=False)
    page.apply_redactions(
        images=fitz.PDF_REDACT_IMAGE_NONE,
        graphics=fitz.PDF_REDACT_LINE_ART_NONE,
        text=fitz.PDF_REDACT_TEXT_REMOVE,
    )


def _clear_template_region(page, rect):
    """Remove hidden template text, then retain the existing white cover."""
    _remove_template_text(page, [rect])
    _draw_clear_rect(page, rect)


def _get_textwriter_font(fontname):
    if not EMBED_INSERT_FONTS:
        builtin = "hebo" if fontname in {"calibri-bold", "hebo"} else "helv"
        key = ("builtin", builtin)
        if key not in _TEXTWRITER_FONT_CACHE:
            _TEXTWRITER_FONT_CACHE[key] = fitz.Font(builtin)
        return _TEXTWRITER_FONT_CACHE[key]

    if fontname == 'calibri' and os.path.exists(CALIBRI_REGULAR_FONT):
        key = ('file', CALIBRI_REGULAR_FONT)
        if key not in _TEXTWRITER_FONT_CACHE:
            _TEXTWRITER_FONT_CACHE[key] = fitz.Font(fontfile=CALIBRI_REGULAR_FONT)
        return _TEXTWRITER_FONT_CACHE[key]

    if fontname == 'calibri-bold' and os.path.exists(CALIBRI_BOLD_FONT):
        key = ('file', CALIBRI_BOLD_FONT)
        if key not in _TEXTWRITER_FONT_CACHE:
            _TEXTWRITER_FONT_CACHE[key] = fitz.Font(fontfile=CALIBRI_BOLD_FONT)
        return _TEXTWRITER_FONT_CACHE[key]

    builtin = fontname if fontname in {'helv', 'hebo'} else 'helv'
    key = ('builtin', builtin)
    if key not in _TEXTWRITER_FONT_CACHE:
        _TEXTWRITER_FONT_CACHE[key] = fitz.Font(builtin)
    return _TEXTWRITER_FONT_CACHE[key]


def _fit_font_size(fontname, text, fontsize, max_width=None, min_fontsize=4.5):
    """Shrink only overflowing text; keep the requested size for normal values."""
    if max_width is None or not text:
        return fontsize
    try:
        available = float(max_width)
        requested = float(fontsize)
        minimum = min(float(min_fontsize), requested)
    except (TypeError, ValueError):
        return fontsize
    if available <= 0 or requested <= 0 or minimum <= 0:
        return fontsize

    width = _get_textwriter_font(fontname).text_length(
        str(text),
        fontsize=requested,
    )
    if width <= available or width <= 0:
        return requested
    return max(minimum, requested * available / width)


def _insert_text_items(page, inserts):
    if not inserts:
        return

    try:
        writer = fitz.TextWriter(page.rect)
        for item in inserts:
            text = str(item.get("text", ""))
            if not text:
                continue
            fontname = item.get("font", "calibri")
            fontsize = _fit_font_size(
                fontname,
                text,
                item.get("size", 8.0),
                item.get("max_width"),
                item.get("min_size", 4.5),
            )
            writer.append(
                fitz.Point(item["x"], item["y"]),
                text,
                font=_get_textwriter_font(fontname),
                fontsize=fontsize,
            )
        writer.write_text(page, color=(0, 0, 0))
    except Exception:
        for item in inserts:
            _insert_text_with_font_fitted(
                page,
                fitz.Point(item["x"], item["y"]),
                item["text"],
                fontname=item.get("font", "calibri"),
                fontsize=item.get("size", 8.0),
                color=(0, 0, 0),
                max_width=item.get("max_width"),
                min_fontsize=item.get("min_size", 4.5),
            )


def _insert_text_with_font_fitted(
    page,
    point,
    text,
    fontname="helv",
    fontsize=DEFAULT_FONT_SIZE,
    color=(0, 0, 0),
    clip=None,
    max_width=None,
    min_fontsize=4.5,
):
    """
    ( Calibri )

     DejaVu  Calibri ,

    Args:
        page: PDF
        point:
        text:
        fontname: ("helv", "hebo", "calibri", "calibri-bold")
        fontsize:
        color:
        clip: ,
    """
    fontsize = _fit_font_size(
        fontname,
        text,
        fontsize,
        max_width,
        min_fontsize,
    )
    actual_fontname = fontname

    if not EMBED_INSERT_FONTS:
        if fontname == 'calibri':
            actual_fontname = "helv"
        elif fontname == 'calibri-bold':
            actual_fontname = "hebo"
        else:
            actual_fontname = FONT_NAME_MAP.get(fontname, fontname)
        page.insert_text(point, text, fontname=actual_fontname, fontsize=fontsize, color=color)
        return

    if fontname == 'calibri':
        if os.path.exists(CALIBRI_REGULAR_FONT):
            actual_fontname = "CalibriRegular"
            _ensure_page_font(page, CALIBRI_REGULAR_FONT, actual_fontname)
        else:
            actual_fontname = "helv"
    elif fontname == 'calibri-bold':
        if os.path.exists(CALIBRI_BOLD_FONT):
            actual_fontname = "CalibriBold"
            _ensure_page_font(page, CALIBRI_BOLD_FONT, actual_fontname)
        else:
            actual_fontname = "hebo"
    else:
        actual_fontname = FONT_NAME_MAP.get(fontname, fontname)

    page.insert_text(point, text, fontname=actual_fontname, fontsize=fontsize, color=color)


def insert_text_with_font(
    page,
    point,
    text,
    fontname="helv",
    fontsize=DEFAULT_FONT_SIZE,
    color=(0, 0, 0),
    clip=None,
):
    """Insert text using the stable public layout API."""
    return _insert_text_with_font_fitted(
        page,
        point,
        text,
        fontname=fontname,
        fontsize=fontsize,
        color=color,
        clip=clip,
    )


def get_field_positions(page):
    """


    Returns:
        tuple: (field_positions, is_mpo_template)
            field_positions: list,  [{'cable_label': {'bbox':..., 'origin':..., 'size':...}, ...}, ...]
            is_mpo_template: bool, MPO
    """
    blocks = page.get_text("dict")["blocks"]

    # y
    rows = {}
    for block in blocks:
        if "lines" not in block:
            continue
        for line in block["lines"]:
            y = round(line["bbox"][1], 0)
            if y not in rows:
                rows[y] = []
            for span in line["spans"]:
                text = span["text"].strip()
                if text:
                    rows[y].append({
                        'text': text,
                        'x': span["bbox"][0],
                        'bbox': span["bbox"],
                        'size': span["size"],
                        'origin': span.get("origin", None)  # origin
                    })

    # : Limit
    # Cat5e: Limit x  200
    # MPO: Limit x  96
    is_mpo_template = False
    for y in rows.keys():
        spans = sorted(rows[y], key=lambda s: s['x'])
        for span in spans:
            if 'Limit' in span['text'] or 'GBASE' in span['text']:
                if span['x'] < 150:  # MPOLimitx=96
                    is_mpo_template = True
                break

    # (#)
    # : MPO, Cable Label(#)spans[0],
    # PDF.
    # : yspan#, Cable Label xspan.
    field_positions = []
    for y in sorted(rows.keys()):
        spans = sorted(rows[y], key=lambda s: s['x'])

        # MPO: Cable Label(x < 50  text#)
        # span#
        has_cable_label = any(s['x'] < 50 and s['text'].startswith('#') for s in spans)
        has_any_hash = any(s['text'].startswith('#') for s in spans)

        # MPO, has_cable_label
        # Cat5e, has_any_hash
        is_data_row = has_cable_label if is_mpo_template else (spans and has_any_hash)

        if not is_data_row:
            continue

        row_fields = {}

        #
        for span in spans:
                x = span['x']
                bbox = span['bbox']
                text = span['text']
                origin = span['origin']

                # x
                if is_mpo_template:
                    # MPO
                    if x < 50:
                        row_fields['cable_label'] = {'bbox': bbox, 'origin': origin, 'size': span['size']}
                    elif 50 < x < 170:  # Limitx=96
                        row_fields['limit'] = {'bbox': bbox, 'origin': origin, 'size': span['size']}
                    elif 170 < x < 220:  # Lengthx=196
                        row_fields['length'] = {'bbox': bbox, 'origin': origin, 'size': span['size']}
                    elif 220 < x < 270:  # Marginx=237
                        row_fields['next_margin'] = {'bbox': bbox, 'origin': origin, 'size': span['size']}
                    elif 270 < x < 310 and '-' in text:  # MPO Date x=280.68
                        row_fields['date'] = {'bbox': bbox, 'origin': origin, 'size': span['size']}
                    elif 310 < x < 380:  # MPO Time x=318.01
                        row_fields['time'] = {'bbox': bbox, 'origin': origin, 'size': span['size']}
                else:
                    # Cat5e
                    if x < 50:
                        row_fields['cable_label'] = {'bbox': bbox, 'origin': origin, 'size': span['size']}
                    elif 190 < x < 210:
                        row_fields['limit'] = {'bbox': bbox, 'origin': origin, 'size': span['size']}
                    elif 290 < x < 310:
                        row_fields['length'] = {'bbox': bbox, 'origin': origin, 'size': span['size']}
                    elif 330 < x < 350:
                        row_fields['next_margin'] = {'bbox': bbox, 'origin': origin, 'size': span['size']}
                    elif 430 < x < 450:
                        row_fields['date'] = {'bbox': bbox, 'origin': origin, 'size': span['size']}
                    elif x > 460:
                        row_fields['time'] = {'bbox': bbox, 'origin': origin, 'size': span['size']}

        # has beenDateTime
        # MPOCable Label
        if 'date' not in row_fields or 'time' not in row_fields:
            # DateTime
            prev_y = y - 1  #
            date_field = None
            time_field = None
            if prev_y in rows:
                prev_spans = sorted(rows[prev_y], key=lambda s: s['x'])
                for span in prev_spans:
                    x = span['x']
                    text = span['text']
                    bbox = span['bbox']
                    origin = span['origin']

                    if is_mpo_template:
                        # MPO: Datex=281, Timex=318
                        if 270 < x < 310 and '-' in text:  # Date,  '29-01-2026'
                            date_field = {'bbox': bbox, 'origin': origin, 'size': span['size']}
                        elif x > 310:  # Time,  '01:43:17 PM'
                            time_field = {'bbox': bbox, 'origin': origin, 'size': span['size']}
                    else:
                        # Cat5e
                        if 430 < x < 450 and '-' in text:  # Date
                            date_field = {'bbox': bbox, 'origin': origin, 'size': span['size']}
                        elif x > 460:  # Time
                            time_field = {'bbox': bbox, 'origin': origin, 'size': span['size']}

            # Date, row_fields
            if date_field:
                row_fields['date'] = date_field
            # Time, row_fields
            if time_field:
                row_fields['time'] = time_field

        # MPOLimit,
        if is_mpo_template and 'limit' not in row_fields:
            next_y = y + 1
            if next_y in rows:
                next_spans = sorted(rows[next_y], key=lambda s: s['x'])
                # Limit('GBASE')
                for span in next_spans:
                    if 'GBASE' in span['text']:
                        # Limit, y
                        limit_bbox = fitz.Rect(
                            span['bbox'][0],
                            rows[y][0]['bbox'][1],  # y
                            span['bbox'][2],
                            rows[y][0]['bbox'][3]
                        )
                        limit_origin = (span['origin'][0], rows[y][0]['origin'][1])
                        row_fields['limit'] = {
                            'bbox': limit_bbox,
                            'origin': limit_origin,
                            'size': span['size']
                        }
                        break

        field_positions.append(row_fields)

    return field_positions, is_mpo_template


def clear_row_images(page, start_row, end_row, is_mpo_template=False):
    """
    (CU, )

    Args:
        page: PDF
        start_row: (0-based)
        end_row: ()
        is_mpo_template: MPO
    """
    template_kind = "mpo" if is_mpo_template else "cat5e"
    clear_padding = 0.6
    row_rects_by_column = []

    for column_center in _ROW_IMAGE_COLUMN_CENTERS[template_kind]:
        column_rects = []
        seen_rects = set()
        for image in page.get_images(full=True):
            for image_rect in page.get_image_rects(image[0]):
                rect = fitz.Rect(image_rect)
                if not (10.0 <= rect.width <= 13.0 and 10.0 <= rect.height <= 13.0):
                    continue
                if abs((rect.x0 + rect.x1) / 2 - column_center) > 2.0:
                    continue
                rect_key = tuple(round(value, 3) for value in rect)
                if rect_key in seen_rects:
                    continue
                seen_rects.add(rect_key)
                column_rects.append(rect)
        column_rects.sort(key=lambda rect: rect.y0)
        row_rects_by_column.append(column_rects)

    for row in range(start_row, end_row):
        for column_index, column_rects in enumerate(row_rects_by_column):
            if row < len(column_rects):
                image_rect = column_rects[row]
            else:
                first_rect = _ROW_IMAGE_FIRST_RECTS[template_kind][column_index]
                y_offset = row * _RESULT_ICON_ROW_PITCH
                image_rect = first_rect + (0, y_offset, 0, y_offset)
            rect = fitz.Rect(
                image_rect.x0 - clear_padding,
                image_rect.y0 - clear_padding,
                image_rect.x1 + clear_padding,
                image_rect.y1 + clear_padding,
            )
            _draw_clear_rect(page, rect)

def _iter_page_spans(page):
    spans = []
    for block in page.get_text("dict").get("blocks", []):
        if "lines" not in block:
            continue
        for line in block["lines"]:
            for span in line["spans"]:
                text = span["text"].strip()
                if not text:
                    continue
                spans.append({
                    "text": text,
                    "bbox": span["bbox"],
                    "origin": span.get("origin"),
                    "size": span["size"],
                    "x": span["bbox"][0],
                    "y": span["bbox"][1],
                })
    return spans


def _get_lc_rows(page, max_y=None):
    """Collect LC data rows and their template text positions."""
    spans = _iter_page_spans(page)
    label_spans = [
        span for span in spans
        if span["text"].startswith("#")
        and 15 <= span["x"] <= 60
        and span["bbox"][1] > 100
        and (max_y is None or span["bbox"][1] < max_y)
    ]
    label_spans.sort(key=lambda span: (span["origin"][1] if span.get("origin") else span["bbox"][1]))

    def same_row(span, baseline):
        origin = span.get("origin")
        y = origin[1] if origin else span["bbox"][3]
        return abs(y - baseline) <= 2.2

    rows = []
    for label in label_spans:
        baseline = label["origin"][1] if label.get("origin") else label["bbox"][3]
        row_spans = [span for span in spans if same_row(span, baseline)]

        def find_in_x(min_x, max_x, predicate=None):
            candidates = [
                span for span in row_spans
                if min_x <= span["x"] <= max_x
                and (predicate is None or predicate(span["text"]))
            ]
            if not candidates:
                return None
            candidates.sort(key=lambda span: span["x"])
            return candidates[0]

        row = {
            "baseline": baseline,
            "cable_label": label,
            "limit": find_in_x(80, 155, lambda text: bool(text)),
            "length": find_in_x(175, 215, lambda text: bool(text)),
            "next_margin": find_in_x(220, 260, lambda text: bool(text)),
            "date_time": find_in_x(310, 500, lambda text: "-" in text or "/" in text),
        }
        rows.append(row)

    return rows


def _expanded_rect(bbox, x_pad=1.2, y_pad=1.0):
    rect = fitz.Rect(bbox)
    rect.x0 -= x_pad
    rect.x1 += x_pad
    rect.y0 -= y_pad
    rect.y1 += y_pad
    return rect


def _row_clear_rect(row, right=500):
    baseline = row["baseline"]
    return fitz.Rect(13, baseline - 9.5, right, baseline + 5.8)


def _format_pdf_value(value):
    if value is None:
        return ""
    if isinstance(value, bool):
        return str(value)
    if isinstance(value, (int, float)):
        if float(value).is_integer():
            return str(int(value))
        return f"{float(value):.1f}".rstrip("0").rstrip(".")
    return str(value)


# The three fixed A4 forms have unused space to the right of Date & Time.
# (safe narrow width, left edge of the Limit strip, translation in points).
# Keep the original result, factory and media icons, including FAIL artwork.
_LABEL_COLUMNS = {
    "cat5e": (161.0, 196.0, 36.0),
    "lc": (55.0, 86.0, 146.0),
    "mpo": (63.0, 92.0, 141.0),
}
_WIDE_LABEL_WIDTH = 202.0
_MIN_LONG_LABEL_SIZE = 5.5


def _label_style(label):
    # Use the Calibri-metric font across all label lengths so vertical and
    # console labels stay visually consistent with the Softing template.
    if len(label) <= 13:
        return {"font": "calibri", "min_size": 4.5}
    return {"font": "calibri", "min_size": _MIN_LONG_LABEL_SIZE}


def _needs_wide_labels(records, kind):
    """Check all rows before rendering. Never let a minimum-size clamp overflow."""
    normal_width = _LABEL_COLUMNS[kind][0]
    wide = False
    # Align width validation with the actual Carlito-Regular font metrics used
    # for rendering and mirrored in src/domain/report/schema.ts.
    font = _get_textwriter_font("calibri")
    for record in records:
        raw = _raw_label(record)
        if len(raw) > 65:
            raise ValueError("Cable Label exceeds the 65 character limit")
        if raw and not re.fullmatch(r"[A-Za-z0-9 #_/&().+:,\[\]@-]+", raw):
            raise ValueError("Cable Label contains unsupported characters")
        # Match the schema's reservation for the optional LC prefix.
        prefixed = raw if raw.startswith("#") else "#" + raw
        if font.text_length(prefixed, fontsize=_MIN_LONG_LABEL_SIZE) > _WIDE_LABEL_WIDTH:
            raise ValueError("Cable Label exceeds the readable PDF column width")
        if not wide:
            label = prefixed if kind == "lc" else raw
            style = _label_style(label)
            normal_font = _get_textwriter_font(style["font"])
            # Use the spare space before reducing a long label below 6 pt.
            size = 6.0 if len(label) > 13 else style["min_size"]
            wide = normal_font.text_length(label, fontsize=size) > normal_width
    return wide


def _insert_wide_labels(page, records, kind):
    """Move the vector columns together and add one searchable span per label."""
    if not records:
        return
    _, left, shift = _LABEL_COLUMNS[kind]
    first = _RESULT_ICON_FIRST_RECTS[kind].y0 + 7.0
    last = first + _RESULT_ICON_ROW_PITCH * (len(records) - 1)
    strip = fitz.Rect(left, 76.0, 568.0 - shift, last + 6.5)
    with fitz.open() as columns:
        columns.insert_pdf(page.parent, from_page=page.number, to_page=page.number)
        # show_pdf_page's visual clip alone leaves out-of-bounds text in
        # extraction. Physically clip the source and redact the old positions.
        columns[0].clip_to_rect(strip)
        _clear_template_region(page, strip)
        page.show_pdf_page(strip + (shift, 0, shift, 0), columns, 0, clip=strip)

    inserts = []
    for index, record in enumerate(records):
        label = _format_lc_label(record) if kind == "lc" else _raw_label(record)
        inserts.append({
            "x": 27.0,
            "y": first + index * _RESULT_ICON_ROW_PITCH,
            "text": label,
            "font": "calibri",
            "size": 8.0,
            "max_width": _WIDE_LABEL_WIDTH,
            "min_size": _MIN_LONG_LABEL_SIZE,
        })
    _insert_text_items(page, inserts)


def _raw_label(record):
    return str(record.get("cable_label") or record.get("cable_number") or "").strip()


def _format_lc_label(record):
    label = _raw_label(record)
    if label and not label.startswith("#"):
        label = f"#{label}"
    return label


def _format_lc_datetime(record):
    date_time = str(record.get("date_time") or "").strip()
    if date_time:
        return date_time

    date_part = str(record.get("date") or "").strip()
    time_part = str(record.get("time") or "").strip()
    return f"{date_part} {time_part}".strip()


def _split_pdf_datetime(record):
    date_time = str(record.get("date_time") or "").strip()
    if date_time:
        parts = date_time.split(" ", 1)
        date_part = parts[0].strip() if parts else ""
        time_part = parts[1].strip() if len(parts) > 1 else ""
        return date_part, time_part

    return (
        str(record.get("date") or "").strip(),
        str(record.get("time") or "").strip(),
    )


def _replace_template_datetimes(page, page_records):
    if not page_records:
        return
    replace_times_in_page_stream(page, page_records, 0, std_tj_record_offset=0)
    _fix_f2_cmap_for_dates(page.parent)
    replace_dates_in_tj_format(page, page_records, 0)


def _field_baseline(field):
    return field["origin"][1] if field and field.get("origin") else field["bbox"][3]


def _field_size(*fields, default=8.0):
    for field in fields:
        if field and field.get("size"):
            return field["size"]
    return default


def _text_width_for_insert(fontname, text, size):
    try:
        return _get_textwriter_font(fontname).text_length(str(text), fontsize=size)
    except Exception:
        try:
            return fitz.Font('helv').text_length(str(text), fontsize=size)
        except Exception:
            return 0.0


def _rewrite_lc_datetimes(page, rows, page_records):
    """Clear and redraw LC Date & Time values so stale template text cannot remain."""
    redacts = []
    inserts = []

    for row_idx, record in enumerate(page_records):
        if row_idx >= len(rows):
            break

        field = rows[row_idx].get("date_time")
        if not field:
            continue

        baseline = _field_baseline(field)
        redacts.append(fitz.Rect(field["bbox"][0] - 1.4, field["bbox"][1] - 1.0, 505.0, field["bbox"][3] + 1.0))
        inserts.append({
            "x": field["bbox"][0],
            "y": baseline,
            "text": _format_lc_datetime(record),
            "size": _field_size(field),
            "font": "calibri",
        })

    _apply_redacts_and_inserts(page, redacts, inserts)


def _queue_site_header_update(page, site, redacts, inserts):
    if not site:
        return False

    spans = _iter_page_spans(page)
    anchor_spans = [
        span for span in spans
        if 55 <= span["bbox"][1] <= 72
        and "Site:" in span["text"]
        and span["x"] < 130
    ]
    if not anchor_spans:
        redacts.append(fitz.Rect(18.5, 57.5, 210.0, 73.4))
        inserts.append({
            "x": 20.0,
            "y": 70.0,
            "text": f"Site:  {site}",
            "size": 8.0,
            "font": "calibri-bold",
            "max_width": 188.0,
            "min_size": 4.5,
        })
        return True

    anchor = min(anchor_spans, key=lambda span: span["bbox"][0])
    anchor_center_y = (anchor["bbox"][1] + anchor["bbox"][3]) / 2
    site_spans = [
        span for span in spans
        if span["bbox"][0] < 210
        and abs(((span["bbox"][1] + span["bbox"][3]) / 2) - anchor_center_y) < 2.5
    ]
    if not site_spans:
        site_spans = anchor_spans

    y0 = max(57.5, min(span["bbox"][1] for span in site_spans) - 0.8)
    y1 = min(73.4, max(span["bbox"][3] for span in site_spans) + 0.4)
    baseline = anchor["origin"][1] if anchor.get("origin") else 70.0
    font_size = anchor.get("size", 8.0)
    redacts.append(fitz.Rect(18.5, y0, 210.0, y1))
    inserts.append({
        "x": 20.0,
        "y": baseline,
        "text": f"Site:  {site}",
        "size": font_size,
        "font": "calibri-bold",
        "max_width": 188.0,
        "min_size": 4.5,
    })
    return True


def _draw_site_header(page, site):
    redacts = []
    inserts = []
    if not _queue_site_header_update(page, site, redacts, inserts):
        return False
    _apply_redacts_and_inserts(page, redacts, inserts)
    return True


def _queue_lc_site_update(page, site, redacts, inserts):
    _queue_site_header_update(page, site, redacts, inserts)


def _cover_rect(page, rect):
    page.draw_rect(rect, color=(1, 1, 1), fill=(1, 1, 1), width=0)


def _result_icon_rect(template_kind, row_index):
    first = _RESULT_ICON_FIRST_RECTS[template_kind]
    y_offset = row_index * _RESULT_ICON_ROW_PITCH
    return fitz.Rect(first.x0, first.y0 + y_offset, first.x1, first.y1 + y_offset)


def _draw_fail_result_icon(page, rect):
    _cover_rect(page, rect)
    center = fitz.Point((rect.x0 + rect.x1) / 2, (rect.y0 + rect.y1) / 2)
    page.draw_circle(
        center,
        _FAIL_ICON_OUTER_RADIUS,
        color=_FAIL_ICON_RING_GRAY,
        fill=_FAIL_ICON_RING_GRAY,
        width=0.1,
    )
    page.draw_circle(
        center,
        _FAIL_ICON_INNER_RADIUS,
        color=_FAIL_ICON_RED,
        fill=_FAIL_ICON_RED,
        width=0.1,
    )
    cross_center = fitz.Point(center.x, center.y + _FAIL_ICON_CROSS_Y_OFFSET)
    page.draw_line(
        fitz.Point(
            cross_center.x - _FAIL_ICON_CROSS_OFFSET,
            cross_center.y - _FAIL_ICON_CROSS_OFFSET,
        ),
        fitz.Point(
            cross_center.x + _FAIL_ICON_CROSS_OFFSET,
            cross_center.y + _FAIL_ICON_CROSS_OFFSET,
        ),
        color=(1, 1, 1),
        width=_FAIL_ICON_CROSS_WIDTH,
        lineCap=1,
    )
    page.draw_line(
        fitz.Point(
            cross_center.x - _FAIL_ICON_CROSS_OFFSET,
            cross_center.y + _FAIL_ICON_CROSS_OFFSET,
        ),
        fitz.Point(
            cross_center.x + _FAIL_ICON_CROSS_OFFSET,
            cross_center.y - _FAIL_ICON_CROSS_OFFSET,
        ),
        color=(1, 1, 1),
        width=_FAIL_ICON_CROSS_WIDTH,
        lineCap=1,
    )


def _draw_failed_result_icons(page, records, template_kind):
    for row_index, record in enumerate(records):
        if str(record.get("result", "")).strip().upper() == "FAIL":
            _draw_fail_result_icon(page, _result_icon_rect(template_kind, row_index))


def _redraw_outline(page, rect, width=1.0):
    pad = 1.4
    _cover_rect(page, fitz.Rect(rect.x0 - pad, rect.y0 - pad, rect.x1 + pad, rect.y0 + pad))
    _cover_rect(page, fitz.Rect(rect.x0 - pad, rect.y0 - pad, rect.x0 + pad, rect.y1 + pad))
    _cover_rect(page, fitz.Rect(rect.x1 - pad, rect.y0 - pad, rect.x1 + pad, rect.y1 + pad))
    _cover_rect(page, fitz.Rect(rect.x0 - pad, rect.y1 - pad, rect.x1 + pad, rect.y1 + pad))
    page.draw_rect(rect, color=(0, 0, 0), width=width)


def _redraw_lc_data_outline(page, bottom_y=800.7659912109375):
    _redraw_outline(page, fitz.Rect(10.0, 74.0, 575.0, bottom_y), width=1.0)


def _queue_page_number_update(page, page_num, redacts, inserts):
    for span in _iter_page_spans(page):
        if "Page :" not in span["text"]:
            continue
        redacts.append(_expanded_rect(span["bbox"], 1.5, 1.0))
        baseline = span["origin"][1] if span.get("origin") else span["bbox"][3]
        page_text = f"Page : {page_num}"
        page_size = span["size"]
        page_width = _text_width_for_insert("calibri", page_text, page_size)
        page_x = min(float(span["bbox"][0]), 575.0 - page_width)
        inserts.append({
            "x": page_x,
            "y": baseline,
            "text": page_text,
            "size": page_size,
            "font": "calibri",
        })
        return


def _apply_redacts_and_inserts(page, redacts, inserts):
    _remove_template_text(page, redacts)
    _draw_clear_rects(page, redacts)
    _insert_text_items(page, inserts)
