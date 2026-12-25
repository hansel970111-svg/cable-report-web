from pathlib import Path
import re
import sys

import fitz
import pytest


ROOT = Path(__file__).resolve().parents[2]
sys.path.insert(0, str(ROOT / "scripts"))

from pdf_engine.dispatch import edit_report  # noqa: E402


BOUNDARY_LABEL = "#" + "W" * 12
BOUNDARY_SITE = "W" * 18
MIN_READABLE_SIZE = 4.5


def _text_spans(page):
    return [
        span
        for block in page.get_text("dict").get("blocks", [])
        for line in block.get("lines", [])
        for span in line.get("spans", [])
        if str(span.get("text", "")).strip()
    ]


@pytest.mark.parametrize(
    ("kind", "template", "limit", "label_right", "limit_right"),
    [
        ("cat5e", "assets/M138-DE46-OOB-Cat5e.pdf", "TIA - Cat 5e Channel", 190.0, 270.0),
        ("mpo", "assets/M138-DE46-P-A-MPO.pdf", "200GBASE-SR10", 92.0, 170.0),
        ("lc", "assets/M138-DE46-D-P-cross-LC.pdf", "Link Validation", 84.0, 155.0),
    ],
)
def test_boundary_fields_fit_their_real_columns_and_remove_template_payload(
    kind,
    template,
    limit,
    label_right,
    limit_right,
    tmp_path,
):
    output = tmp_path / f"{kind}-field-boundary.pdf"
    record = {
        "id": "boundary-1",
        "cable_label": BOUNDARY_LABEL,
        "cable_number": BOUNDARY_LABEL.removeprefix("#"),
        "limit": limit,
        "result": "PASS",
        "length": 99999.9,
        "next_margin": -99.9,
        "date_time": "15-05-2026 09:00:00 AM",
    }

    result = edit_report(ROOT / template, output, [record], BOUNDARY_SITE)
    expected_pages = 2 if kind in {"cat5e", "mpo"} else 1
    assert result.pages == expected_pages
    assert result.records == 1

    with fitz.open(output) as document:
        assert document.page_count == expected_pages
        assert document.is_repaired is False
        page = document[0]
        summary_page = document[-1]
        spans = _text_spans(page)
        summary_spans = _text_spans(summary_page)
        text = "\n".join(p.get_text("text") for p in document)

        label_spans = [span for span in spans if span["text"] == BOUNDARY_LABEL]
        assert len(label_spans) == 1
        assert label_spans[0]["bbox"][2] <= label_right + 0.25
        assert MIN_READABLE_SIZE <= label_spans[0]["size"] <= 8.0

        limit_spans = [span for span in spans if span["text"] == limit]
        assert len(limit_spans) == 1
        assert limit_spans[0]["bbox"][2] <= limit_right + 0.25
        assert MIN_READABLE_SIZE <= limit_spans[0]["size"] <= 8.0

        site_header = [
            span for span in spans
            if span["text"] == f"Site:  {BOUNDARY_SITE}"
        ]
        assert len(site_header) == 1
        assert site_header[0]["bbox"][2] <= 210.0
        assert MIN_READABLE_SIZE <= site_header[0]["size"] <= 8.0

        site_summary = [
            span for span in summary_spans
            if span["text"] == f"Total for Site: {BOUNDARY_SITE}"
        ]
        assert len(site_summary) == 1
        assert site_summary[0]["bbox"][2] <= 210.0
        assert MIN_READABLE_SIZE <= site_summary[0]["size"] <= 8.0

        signature_spans = [
            span for span in summary_spans
            if span["text"] == "Signature:______________________"
        ]
        assert len(signature_spans) == 1
        assert signature_spans[0]["bbox"][2] <= 575.0

        # A new Site must replace the template Site in both header and summary.
        assert "M138-DE46" not in text
        assert text.count("Total for Site:") == 1
        assert text.count("Total for Selected Reports") == 1
        assert text.count("Signature:______________________") == 1
        assert len(re.findall(r"Printed: \d{4}/\d{1,2}/\d{1,2} \d{2}:\d{2}:\d{2}", text)) == 1
        if kind in {"cat5e", "mpo"}:
            assert f"Site:  {BOUNDARY_SITE}" not in summary_page.get_text("text")
            page_num_spans = [span for span in spans if span["text"] == "Page : 1"]
            assert len(page_num_spans) == 1
            assert page_num_spans[0]["bbox"][2] <= 575.25

        # Rendering the extreme page is part of the regression: geometry-only
        # success must not hide a damaged or blank PDF page.
        pixmap = page.get_pixmap(matrix=fitz.Matrix(2, 2), colorspace=fitz.csRGB, alpha=False)
        assert (pixmap.width, pixmap.height, pixmap.n) == (1190, 1684, 3)
        assert min(pixmap.samples) < 64


def test_cat5e_template_alignment_invariants(tmp_path):
    """Verify Cat5e aligns with the Softing template (Calibri-metric font, standalone summary, spacing, icons)."""
    output = tmp_path / "cat5e-template-aligned.pdf"
    records = [
        {
            "id": f"rec-{idx + 1}",
            "cable_label": f"D2-2-C07_39.DE46-{idx + 1}",
            "cable_number": f"D2-2-C07_39.DE46-{idx + 1}",
            "limit": "TIA - Cat 5e Channel",
            "result": "PASS",
            "length": 7,
            "next_margin": 12.0 if idx == 0 else 11.5,
            "date_time": f"31-03-2026 02:56:{38 + idx:02d} PM",
        }
        for idx in range(47)
    ]

    result = edit_report(
        ROOT / "assets/M138-DE46-OOB-Cat5e.pdf",
        output,
        records,
        "DE46-M140",
    )
    assert result.pages == 3
    assert result.records == 47

    with fitz.open(output) as document:
        assert document.page_count == 3
        p1_spans = _text_spans(document[0])
        p2_spans = _text_spans(document[1])
        p3_spans = _text_spans(document[2])

        # 1. Dynamic text embeds Carlito (Calibri-metric) instead of Helvetica.
        assert all("Helvetica" not in span["font"] for span in p1_spans + p2_spans + p3_spans)
        assert any("Carlito" in span["font"] for span in p1_spans)
        assert any("Carlito" in span["font"] for span in p3_spans)

        # 2. Site header uses two spaces after Site: and appears only on page 1.
        assert any(span["text"] == "Site:  DE46-M140" for span in p1_spans)
        assert not any("Site:" in span["text"] for span in p2_spans)
        assert not any(span["text"].startswith("Site:") for span in p3_spans)

        # 3. Date & Time contains a literal space between date and time.
        assert any(span["text"] == "31-03-2026 02:56:38 PM" for span in p1_spans)

        # 4. Integer NEXT Margin omits trailing .0 while fractional keeps 1 decimal.
        row1_margin = [
            span["text"] for span in p1_spans
            if 330.0 <= span["bbox"][0] <= 360.0 and 105.0 <= span["bbox"][1] <= 122.0
        ]
        row2_margin = [
            span["text"] for span in p1_spans
            if 330.0 <= span["bbox"][0] <= 360.0 and 120.0 <= span["bbox"][1] <= 137.0
        ]
        assert row1_margin == ["12"]
        assert row2_margin == ["11.5"]

        # 5. Page numbers and Signature stay strictly inside the right border x=575.0.
        for page_idx, spans in enumerate((p1_spans, p2_spans), 1):
            page_spans = [span for span in spans if span["text"] == f"Page : {page_idx}"]
            assert len(page_spans) == 1
            assert page_spans[0]["bbox"][2] <= 575.25
        sig_spans = [span for span in p3_spans if span["text"] == "Signature:______________________"]
        assert len(sig_spans) == 1
        assert sig_spans[0]["bbox"][2] <= 575.0

        # 6. Standalone summary page uses template 128x128 CU bitmap icons at y=71.5 & 111.5.
        cu_rects = [
            rect
            for image in document[2].get_images(full=True)
            if image[2:4] == (128, 128)
            for rect in document[2].get_image_rects(image[0])
            if rect.x0 <= 35.0
        ]
        assert len(cu_rects) >= 2
        assert any(abs(rect.x0 - 25.0) < 0.2 and abs(rect.y0 - 71.5) < 0.2 for rect in cu_rects)
        assert any(abs(rect.x0 - 25.0) < 0.2 and abs(rect.y0 - 111.5) < 0.2 for rect in cu_rects)


def test_mpo_template_alignment_invariants(tmp_path):
    """Verify MPO aligns with M138-DE46-P-A-MPO.pdf (Carlito, standalone summary, no duplicate Site, MPO bitmap)."""
    output = tmp_path / "mpo-template-aligned.pdf"
    records = [
        {
            "id": f"mpo-{idx + 1}",
            "cable_label": f"#M{idx + 1:03d}",
            "cable_number": f"M{idx + 1:03d}",
            "limit": "200GBASE-SR10",
            "result": "PASS",
            "length": 15,
            "next_margin": 0,
            "date_time": f"30-03-2026 09:16:{idx % 60:02d} AM",
        }
        for idx in range(49)
    ]

    result = edit_report(ROOT / "assets/M138-DE46-P-A-MPO.pdf", output, records, "DE46-M140")
    assert result.pages == 3
    assert result.records == 49

    with fitz.open(output) as document:
        assert document.page_count == 3
        p1_spans, p2_spans, p3_spans = (_text_spans(document[i]) for i in range(3))

        assert all("Helvetica" not in span["font"] for span in p1_spans + p2_spans + p3_spans)
        assert any("Carlito" in span["font"] for span in p1_spans)
        assert any("Carlito" in span["font"] for span in p3_spans)

        # Site header only on page 1, with two spaces after Site:
        assert any(span["text"] == "Site:  DE46-M140" for span in p1_spans)
        assert not any("Site:" in span["text"] for span in p2_spans)
        assert not any(span["text"].startswith("Site:") for span in p3_spans)

        # Literal space in Date & Time and right-aligned page numbers / signature
        assert any(span["text"] == "30-03-2026 09:16:00 AM" for span in p1_spans)
        for page_idx, spans in enumerate((p1_spans, p2_spans), 1):
            page_spans = [span for span in spans if span["text"] == f"Page : {page_idx}"]
            assert len(page_spans) == 1
            assert page_spans[0]["bbox"][2] <= 575.25
        sig_spans = [span for span in p3_spans if span["text"] == "Signature:______________________"]
        assert len(sig_spans) == 1
        assert sig_spans[0]["bbox"][2] <= 575.0

        # Standalone summary page uses template 128x128 MPO bitmap icons at y=71.5 & 111.5
        mpo_rects = [
            rect
            for image in document[2].get_images(full=True)
            if image[2:4] == (128, 128)
            for rect in document[2].get_image_rects(image[0])
            if rect.x0 <= 35.0
        ]
        assert len(mpo_rects) >= 2
        assert any(abs(rect.x0 - 25.0) < 0.2 and abs(rect.y0 - 71.5) < 0.2 for rect in mpo_rects)
        assert any(abs(rect.x0 - 25.0) < 0.2 and abs(rect.y0 - 111.5) < 0.2 for rect in mpo_rects)


def test_lc_template_alignment_invariants(tmp_path):
    """Verify multi-page LC aligns with M138-DE46-D-P-cross-LC.pdf (Carlito, no P2+ Site, FX bitmap icon)."""
    output = tmp_path / "lc-template-aligned.pdf"
    records = [
        {
            "id": f"lc-{idx + 1}",
            "cable_label": f"#L{idx + 1:03d}",
            "cable_number": f"L{idx + 1:03d}",
            "limit": "Link Validation",
            "result": "PASS",
            "length": 20.0 if idx == 0 else 20.5,
            "next_margin": 10.0 if idx == 0 else 10.2,
            "date_time": f"30-03-2026 01:16:{idx % 60:02d} PM",
        }
        for idx in range(49)
    ]

    result = edit_report(ROOT / "assets/M138-DE46-D-P-cross-LC.pdf", output, records, "DE46-M140")
    assert result.pages == 2
    assert result.records == 49

    with fitz.open(output) as document:
        assert document.page_count == 2
        p1_spans, p2_spans = (_text_spans(document[i]) for i in range(2))

        assert all("Helvetica" not in span["font"] for span in p1_spans + p2_spans)
        assert any("Carlito" in span["font"] for span in p1_spans)
        assert any("Carlito" in span["font"] for span in p2_spans)

        # Site header only on page 1, never repeated on page 2
        assert any(span["text"] == "Site:  DE46-M140" for span in p1_spans)
        assert not any(span["text"].startswith("Site:") for span in p2_spans)

        # Page number & signature stay inside right border x=575.0
        page_spans = [span for span in p1_spans if span["text"] == "Page : 1"]
        assert len(page_spans) == 1
        assert page_spans[0]["bbox"][2] <= 575.25
        sig_spans = [span for span in p2_spans if span["text"] == "Signature:______________________"]
        assert len(sig_spans) == 1
        assert sig_spans[0]["bbox"][2] <= 575.0

        # Summary boxes on page 2 reuse template 128x128 FX bitmap icon (no vector yellow circle fill)
        nonwhite_fills = [
            d for d in document[1].get_drawings()
            if d["fill"] is not None and min(d["fill"]) < 0.95
        ]
        assert nonwhite_fills == []
        fx_summary_rects = [
            rect
            for image in document[1].get_images(full=True)
            if image[2:4] == (128, 128)
            for rect in document[1].get_image_rects(image[0])
            if abs(rect.x0 - 25.0) < 0.2 and rect.y0 > 150.0
        ]
        assert len(fx_summary_rects) >= 2


@pytest.mark.parametrize(
    ("limit_value", "cable_label", "expected_limit_right"),
    [
        ("1000GBASE-SR10", "#M001", 170.0),
        ("1600GBASE-SR10", "#M002", 170.0),
        ("400GBASE-DR4", "#M003", 170.0),
        (
            "1000GBASE-SR10",
            "#AAA-AA-AAA-A0-0.AA00-A0-0-A00_0.AA00-AaaaaaaAaaaaaaAaaaaaaa 0/00",
            310.0,
        ),
    ],
)
def test_mpo_four_digit_and_arbitrary_limits_render_complete_with_carlito(
    tmp_path,
    limit_value,
    cable_label,
    expected_limit_right,
):
    """Regression for P0-4: 4-digit MPO limits like 1000GBASE-SR10 must never truncate."""
    output = tmp_path / f"mpo-limit-{limit_value}.pdf"
    records = [
        {
            "id": f"mpo-limit-{idx + 1}",
            "cable_label": cable_label if idx == 0 else f"#M{idx + 1:03d}",
            "cable_number": cable_label.lstrip("#") if idx == 0 else f"M{idx + 1:03d}",
            "limit": limit_value,
            "result": "PASS",
            "length": 15.0,
            "next_margin": 0.0,
            "date_time": f"30-03-2026 09:16:{idx % 60:02d} AM",
        }
        for idx in range(50)
    ]

    result = edit_report(ROOT / "assets/M138-DE46-P-A-MPO.pdf", output, records, "DE46-M140")
    assert result.pages == 3
    assert result.records == 50

    with fitz.open(output) as document:
        assert document.is_repaired is False
        # Verify both data pages (page 1 has 48 rows, page 2 has 2 rows)
        for page_idx, expected_rows in ((0, 48), (1, 2)):
            page = document[page_idx]
            spans = _text_spans(page)
            page_text = page.get_text("text")
            assert "1000GBASE-SR1\n" not in page_text
            assert "200GBASE-SR10" not in page_text
            limit_spans = [span for span in spans if span["text"] == limit_value]
            assert len(limit_spans) == expected_rows
            for span in limit_spans:
                assert "Carlito" in span["font"]
                assert MIN_READABLE_SIZE <= span["size"] <= 8.0
                assert span["bbox"][2] <= expected_limit_right
                # Confirm ink exists at the trailing edge (no clipping/truncation)
                x0, y0, x1, y1 = span["bbox"]
                tail = page.get_pixmap(
                    matrix=fitz.Matrix(4, 4),
                    colorspace=fitz.csGRAY,
                    clip=fitz.Rect(x1 - 3.5, y0, x1 + 0.5, y1),
                )
                assert min(tail.samples) < 128


@pytest.mark.parametrize(
    ("kind", "template", "limit"),
    [
        ("cat5e", "assets/M138-DE46-OOB-Cat5e.pdf", "TIA - Cat 5e Channel"),
        ("lc", "assets/M138-DE46-D-P-cross-LC.pdf", "Link Validation"),
        ("mpo", "assets/M138-DE46-P-A-MPO.pdf", "200GBASE-SR10"),
    ],
)
def test_extended_32char_site_and_ascii_labels_fit_carlito_bounds(
    kind,
    template,
    limit,
    tmp_path,
):
    """Verify 32-char Site with _ . / and extended ASCII labels render cleanly in Carlito."""
    site = "DE46_M140/B2.1_ZONE_0123456789AB"
    assert len(site) == 32
    label = "#R01[A,B]@DE46_01/02"
    output = tmp_path / f"{kind}-site32-ascii.pdf"
    record = {
        "id": "ext-1",
        "cable_label": label,
        "cable_number": label.lstrip("#"),
        "limit": limit,
        "result": "PASS",
        "length": 12.5,
        "next_margin": 11.2,
        "date_time": "15-05-2026 09:00:00 AM",
    }

    edit_report(ROOT / template, output, [record], site)
    with fitz.open(output) as document:
        assert document.is_repaired is False
        p1_spans = _text_spans(document[0])
        summary_spans = _text_spans(document[-1])

        site_header = [s for s in p1_spans if s["text"] == f"Site:  {site}"]
        assert len(site_header) == 1
        assert "Carlito" in site_header[0]["font"]
        assert site_header[0]["bbox"][2] <= 210.0
        assert MIN_READABLE_SIZE <= site_header[0]["size"] <= 8.0

        site_summary = [s for s in summary_spans if s["text"] == f"Total for Site: {site}"]
        assert len(site_summary) == 1
        assert "Carlito" in site_summary[0]["font"]
        assert site_summary[0]["bbox"][2] <= 215.0
        assert MIN_READABLE_SIZE <= site_summary[0]["size"] <= 8.0

        label_spans = [s for s in p1_spans if s["text"] == label]
        assert len(label_spans) == 1
        assert "Carlito" in label_spans[0]["font"]
        assert MIN_READABLE_SIZE <= label_spans[0]["size"] <= 8.0
