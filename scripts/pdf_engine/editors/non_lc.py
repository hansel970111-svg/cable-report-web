"""Shared mechanics for Cat5e and MPO PDF editors."""

from __future__ import annotations

from pathlib import Path
import os
import sys
from typing import Literal, Sequence

import fitz

from ..layout import (
    FONT_SIZE_FACTOR,
    _apply_redacts_and_inserts,
    _draw_clear_rects,
    _draw_failed_result_icons,
    _draw_site_header,
    _field_baseline,
    _field_size,
    _format_pdf_value,
    _insert_text_items,
    _insert_wide_labels,
    _label_style,
    _needs_wide_labels,
    _raw_label,
    _remove_template_text,
    _redraw_outline,
    _split_pdf_datetime,
    _text_width_for_insert,
    clear_row_images,
    get_field_positions,
    save_pdf_compact as _save_pdf_compact,
)
from ..summary import (
    _finish_empty_non_lc_summary_page,
    _finish_non_lc_summary_page,
    _get_data_outline_rect,
    _summary_rows_capacity,
    draw_final_footer as _draw_final_footer,
)
from ..types import CableRecordPayload, PdfEditResult


DATA_TEMPLATE_PAGE = 1


def _debug_log(message: str) -> None:
    if os.environ.get("CAREGE_PDF_DEBUG") == "1":
        print(message, file=sys.stderr)


def fill_page(page, records, start_idx, page_num, is_last_data_page=False):
    """Fill one non-LC data page and return the number of populated rows."""
    field_positions, is_mpo_template = get_field_positions(page)
    if not field_positions:
        return 0

    def get_insert_y(field):
        if field.get('origin'):
            return field['origin'][1]
        return field['bbox'][3] - 2.5

    redact_rects = []
    inserts = []
    processed = 0
    first_empty_row = -1

    for row_idx, fields in enumerate(field_positions):
        record_idx = start_idx + row_idx

        if record_idx >= len(records):
            for field_name in ['cable_label', 'limit', 'length', 'next_margin', 'date', 'time']:
                if field_name in fields:
                    redact_rects.append(fitz.Rect(fields[field_name]['bbox']))

            if first_empty_row < 0:
                first_empty_row = row_idx
            continue

        record = records[record_idx]
        processed += 1

        if 'limit' in fields:
            limit_text = str(record.get('limit') or '').strip()
            if limit_text:
                field = fields['limit']
                bbox = fitz.Rect(field['bbox'])
                limit_left = 92.5 if is_mpo_template else 196.5
                limit_right = 169.0 if is_mpo_template else 269.0
                bottom_pad = 1.8 if is_mpo_template else 1.0
                redact_rects.append(
                    fitz.Rect(
                        max(limit_left, bbox.x0 - 1.2),
                        bbox.y0 - 1.0,
                        limit_right,
                        bbox.y1 + bottom_pad,
                    )
                )
                inserts.append({
                    'x': bbox.x0,
                    'y': _field_baseline(field),
                    'text': limit_text,
                    'size': _field_size(field),
                    'font': 'calibri',
                    'min_size': 4.5,
                    'max_width': (limit_right - 0.5) - bbox.x0,
                })

        if 'length' in fields and not is_mpo_template:
            field = fields['length']
            redact_rects.append(fitz.Rect(field['bbox']))
            length = record.get('length', 0)
            if isinstance(length, (int, float)):
                length_str = str(int(length)) if length == int(length) else f"{length:.1f}"
            else:
                length_str = str(length)
            inserts.append({
                'x': field['bbox'][0],
                'y': get_insert_y(field),
                'text': length_str,
                'size': field['size'],
                'font': 'calibri',
            })

        if 'next_margin' in fields and not is_mpo_template:
            field = fields['next_margin']
            redact_rects.append(fitz.Rect(field['bbox']))
            margin = record.get('next_margin', 0)
            margin_str = _format_pdf_value(margin) if isinstance(margin, (int, float)) else str(margin)
            inserts.append({
                'x': field['bbox'][0],
                'y': get_insert_y(field),
                'text': margin_str,
                'size': field['size'],
                'font': 'calibri',
            })

    page_areas = page.search_for("Page :")
    for area in page_areas:
        expanded_area = fitz.Rect(area.x0, area.y0, 590, area.y1)
        redact_rects.append(expanded_area)

    if first_empty_row >= 0:
        clear_row_images(page, first_empty_row, len(field_positions), is_mpo_template)

    _remove_template_text(page, redact_rects)
    _draw_clear_rects(page, redact_rects)

    # Dates are already replaced - no need to redraw

    # :  clean_contents(),  ToUnicode
    #  CID ()
    # page.clean_contents()

    #
    text_inserts = []
    for item in inserts:
        font = item.get('font', 'helv')  # Helvetica

        # ()
        col_width = item.get('col_width')
        if col_width and font == 'helv':
            #
            #
            import math
            target_width = col_width
            font_obj = fitz.Font(font)

            #
            min_size = 5.0
            max_size = 10.0

            for _ in range(20):  # 20
                mid_size = (min_size + max_size) / 2
                width = font_obj.text_length(item['text'], fontsize=mid_size)
                if width < target_width:
                    min_size = mid_size
                else:
                    max_size = mid_size

            #
            adjusted_size = (min_size + max_size) / 2
        else:
            #  Calibri 8pt
            # Helvetica 7.5pt  Calibri 8pt
            adjusted_size = item['size'] * FONT_SIZE_FACTOR

        entry = {
            "x": item["x"],
            "y": item["y"],
            "text": item["text"],
            "size": adjusted_size,
            "font": font,
        }
        if "max_width" in item:
            entry["max_width"] = item["max_width"]
        if "min_size" in item:
            entry["min_size"] = item["min_size"]
        text_inserts.append(entry)

    # Right-align the page footer to the table right border (x=575.0) so
    # single- and multi-digit page numbers stay strictly inside the frame.
    page_text = f"Page : {page_num}"
    page_width = _text_width_for_insert("calibri", page_text, 8.0)
    page_x = min(550.0, 575.0 - page_width)
    text_inserts.append({
        "x": page_x,
        "y": 827.0,
        "text": page_text,
        "font": "calibri",
        "size": 8.0,
    })
    _insert_text_items(page, text_inserts)

    template_kind = "mpo" if is_mpo_template else "cat5e"
    _draw_failed_result_icons(
        page,
        records[start_idx:start_idx + processed],
        template_kind,
    )

    # :  clean_contents(),  ToUnicode
    # page.clean_contents()

    return processed


def _rewrite_non_lc_datetimes(page, fields, page_records, is_mpo_template=False):
    """Rewrite visible Date & Time text and remove any stale template fragments."""
    redacts = []
    inserts = []

    for row_idx, record in enumerate(page_records):
        if row_idx >= len(fields):
            break

        row = fields[row_idx]
        date_field = row.get("date")
        time_field = row.get("time")
        if not date_field and not time_field:
            continue

        date_part, time_part = _split_pdf_datetime(record)
        row_fields = [item for item in [date_field, time_field] if item]
        y0 = min(item["bbox"][1] for item in row_fields)
        y1 = max(item["bbox"][3] for item in row_fields)
        baseline = (
            (date_field.get("origin")[1] if date_field and date_field.get("origin") else None)
            or (time_field.get("origin")[1] if time_field and time_field.get("origin") else None)
            or y1
        )

        if is_mpo_template:
            clear_x0, clear_x1 = 274.0, 430.0
            fallback_date_x = 280.6
        else:
            clear_x0, clear_x1 = 425.0, 586.0
            fallback_date_x = 430.0

        redacts.append(fitz.Rect(clear_x0, y0 - 1.1, clear_x1, y1 + 1.1))

        datetime_text = f"{date_part} {time_part}".strip()
        if datetime_text:
            datetime_x = (
                date_field["bbox"][0]
                if date_field
                else (time_field["bbox"][0] if time_field else fallback_date_x)
            )
            datetime_y = (
                date_field["origin"][1]
                if date_field and date_field.get("origin")
                else baseline
            )
            inserts.append({
                "x": datetime_x,
                "y": datetime_y,
                "text": datetime_text,
                "size": _field_size(date_field, time_field),
                "font": "calibri",
            })
    _apply_redacts_and_inserts(page, redacts, inserts)


def _rewrite_non_lc_cable_labels(page, fields, page_records, is_mpo_template, wide_labels):
    """Rewrite Cable Label values as real text instead of limited CID digits."""
    redacts = []
    inserts = []
    clear_x1 = 92.0 if is_mpo_template else 190.0

    for row_idx, record in enumerate(page_records):
        if row_idx >= len(fields):
            break

        field = fields[row_idx].get("cable_label")
        if not field:
            continue

        label = _raw_label(record)
        if not label:
            continue

        bbox = fitz.Rect(field["bbox"])
        redacts.append(fitz.Rect(max(0.0, bbox.x0 - 1.4), bbox.y0 - 1.0, clear_x1, bbox.y1 + 1.0))
        if wide_labels:
            continue
        inserts.append({
            "x": bbox.x0,
            "y": _field_baseline(field),
            "text": label,
            "size": _field_size(field),
            **_label_style(label),
            "max_width": clear_x1 - bbox.x0 - 1.0,
        })

    _apply_redacts_and_inserts(page, redacts, inserts)


def edit_non_lc_pdf(
    input_path: Path,
    output_path: Path,
    records: Sequence[CableRecordPayload],
    site: str | None,
    template_kind: Literal["cat5e", "mpo"],
) -> PdfEditResult:
    """Fill a Cat5e or MPO template using the shared non-LC mechanics."""
    input_path = Path(input_path)
    output_path = Path(output_path)
    wide_labels = _needs_wide_labels(records, template_kind)
    template_doc = fitz.open(input_path)
    doc = fitz.open()

    try:
        is_mpo_template = template_kind == "mpo"

        data_template_page = DATA_TEMPLATE_PAGE if len(template_doc) > DATA_TEMPLATE_PAGE + 1 else 0
        template_fields, _ = get_field_positions(template_doc[data_template_page])
        if not template_fields:
            template_fields, _ = get_field_positions(template_doc[0])
            data_template_page = 0

        rows_per_page = max(1, len(template_fields))
        # Align both Cat5e and MPO with their original Softing templates
        # (assets/M138-DE46-OOB-Cat5e.pdf P3 and assets/M138-DE46-P-A-MPO.pdf P6),
        # which always place summary boxes on a dedicated final summary page.
        summary_rows = 0

        total_records = len(records)
        data_pages_needed = max(0, (max(0, total_records - summary_rows) + rows_per_page - 1) // rows_per_page)
        summary_start_idx = min(total_records, data_pages_needed * rows_per_page)

        _debug_log(f"[INFO] template={'MPO' if is_mpo_template else 'Cat5e'} rows/page={rows_per_page} summary_rows={summary_rows} data_pages={data_pages_needed}")

        for page_idx in range(data_pages_needed):
            source_page = 0 if page_idx == 0 else data_template_page
            doc.insert_pdf(template_doc, from_page=source_page, to_page=source_page)
            page = doc[-1]
            start = page_idx * rows_per_page
            fields_for_page, _ = get_field_positions(page)
            processed = fill_page(page, records, start, page_idx + 1)
            page_records = records[start:start + processed]
            _rewrite_non_lc_cable_labels(page, fields_for_page, page_records, is_mpo_template, wide_labels)
            _rewrite_non_lc_datetimes(page, fields_for_page, page_records, is_mpo_template)
            _redraw_outline(page, _get_data_outline_rect(page, default_bottom=810.0 if is_mpo_template else 800.7659912109375), width=1.0)
            if page_idx == 0 and site:
                _draw_site_header(page, site)
            if wide_labels:
                _insert_wide_labels(page, page_records, template_kind)

        summary_record_count = total_records - summary_start_idx
        final_source_page = (
            len(template_doc) - 1
            if summary_record_count == 0
            else (0 if data_pages_needed == 0 else data_template_page)
        )
        doc.insert_pdf(template_doc, from_page=final_source_page, to_page=final_source_page)
        summary_page = doc[-1]
        summary_page_num = data_pages_needed + 1
        if summary_record_count == 0:
            _finish_empty_non_lc_summary_page(summary_page, site, records, is_mpo_template)
        else:
            fields_for_summary, _ = get_field_positions(summary_page)
            processed = fill_page(summary_page, records, summary_start_idx, summary_page_num)
            summary_page_records = records[summary_start_idx:summary_start_idx + processed]
            _rewrite_non_lc_cable_labels(
                summary_page, fields_for_summary, summary_page_records, is_mpo_template, wide_labels,
            )
            _rewrite_non_lc_datetimes(summary_page, fields_for_summary, summary_page_records, is_mpo_template)
            if site:
                _draw_site_header(summary_page, site)
            _finish_non_lc_summary_page(summary_page, fields_for_summary, processed, site, records, is_mpo_template)
            if wide_labels:
                _insert_wide_labels(summary_page, summary_page_records, template_kind)
        _draw_final_footer(summary_page, template_doc[-1])

        _save_pdf_compact(doc, output_path)
    finally:
        doc.close()
        template_doc.close()

    return PdfEditResult(
        output=output_path,
        pages=data_pages_needed + 1,
        records=total_records,
    )
