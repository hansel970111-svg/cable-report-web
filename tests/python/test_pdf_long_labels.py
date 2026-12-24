"""Rendered and extracted boundaries for long, synthetic cable identifiers."""

from pathlib import Path

import fitz
import pytest

from pdf_engine.dispatch import edit_report


ASSETS = Path(__file__).resolve().parents[2] / "assets"
CASES = [
    ("OOB-Cat5e", "TIA - Cat 5e Channel", 46, 116.766, 236.4, 307.0,
     "#AAA-A0-000-A00-0.AA00-A0-000-A00_00.AA00-00(console)"),
    ("D-P-cross-LC", "Link Validation", 46, 116.766, 236.8, 308.109,
     "#AAA-A-A0-A0-A0-0.AA00-A0-0-A00_00.AA00-Aaaaaaaa00"),
    ("P-A-MPO", "200GBASE-SR10", 48, 95.0, 236.9, 311.777,
     "#AAA-AA-AAA-A0-0.AA00-A0-0-A00_0.AA00-AaaaaaaAaaaaaaAaaaaaaa 0/00"),
]


def _record(label, limit, index=0):
    return {
        "id": str(index), "cable_label": label, "cable_number": label.lstrip("#"),
        "limit": limit, "length": 99999.9, "next_margin": -99.9,
        "date_time": "15-05-2026 09:00:00 AM", "result": "FAIL" if index % 2 else "PASS",
    }


def _spans(page):
    return [
        s for b in page.get_text("dict", flags=fitz.TEXTFLAGS_TEXT)["blocks"]
        for line in b["lines"] for s in line["spans"] if s["text"].strip()
    ]


def _assert_visible_ends(page, span):
    # Extracted text alone could be hidden behind a template-clearing rectangle.
    x0, y0, x1, y1 = span["bbox"]
    for left, right in ((x0, x0 + 3), (x1 - 3, x1)):
        ink = page.get_pixmap(
            matrix=fitz.Matrix(4, 4), colorspace=fitz.csGRAY,
            clip=fitz.Rect(left, y0, right, y1),
        )
        assert min(ink.samples) < 128


@pytest.mark.parametrize("stem, limit, capacity, y, limit_x, icon_x, example", CASES)
def test_complete_labels_across_data_and_final_page(
    tmp_path, stem, limit, capacity, y, limit_x, icon_x, example,
):
    template = ASSETS / f"M138-DE46-{stem}.pdf"
    output = tmp_path / "wide.pdf"
    # Exercise short and long labels, and a bare number on the final page.
    labels = ["#0000(console)", example] + ["#0001"] * (capacity - 2) + ["0" * 65]
    records = [_record(value, limit, i) for i, value in enumerate(labels)]
    result = edit_report(template, output, records, "EX-00")
    expected_pages = 3 if stem in {"OOB-Cat5e", "P-A-MPO"} else 2
    assert result.pages == expected_pages
    assert result.records == len(records)

    with fitz.open(output) as doc:
        assert not doc.is_repaired
        data_pages = doc[:2] if stem in {"OOB-Cat5e", "P-A-MPO"} else doc
        for n, page in enumerate(data_pages):
            spans = _spans(page)
            expected = labels[n * capacity:(n + 1) * capacity]
            if stem == "D-P-cross-LC":
                expected = [s if s.startswith("#") else "#" + s for s in expected]
            found = sorted(
                (s for s in spans if abs(s["origin"][0] - 27) < 0.1 and y - 1 <= s["origin"][1] < 810),
                key=lambda s: s["origin"][1],
            )
            assert [s["text"] for s in found] == expected
            limits = [s for s in spans if s["text"] == limit]
            assert len(limits) == len(expected)
            assert all(abs(s["origin"][0] - limit_x) < 1 for s in limits)
            assert all(s["bbox"][2] < icon_x - 2 for s in limits)
            for i, span in enumerate(found):
                assert abs(span["origin"][1] - (y + 15 * i)) < 0.1
                assert 5.5 <= span["size"] <= 8.0
                assert 26.9 <= span["bbox"][0] < span["bbox"][2] <= 229.1
                if len(span["text"]) > 13:
                    _assert_visible_ends(page, span)
            # Check the ink at the translated result icon, including a failed row.
            for i in range(min(len(found), 2)):
                top = y + 15 * i - 7
                icon = page.get_pixmap(
                    matrix=fitz.Matrix(3, 3),
                    clip=fitz.Rect(icon_x, top, icon_x + 12, top + 12),
                )
                rgb = icon.samples
                colors = zip(rgb[::3], rgb[1::3], rgb[2::3])
                assert sum((r - g if i else g - r) > 30 for r, g, _ in colors) > 150
            assert all(s["bbox"][2] <= 572 for s in spans if y - 1 <= s["origin"][1] < 810)


def test_cat_label_fitting_normal_column_preserves_template_geometry(tmp_path):
    output = tmp_path / "normal.pdf"
    labels = ["#0000(console)", "A0-0.AA00-A00.00.AA00-00-00"]
    records = [_record(s, CASES[0][1], i) for i, s in enumerate(labels)]
    edit_report(ASSETS / "M138-DE46-OOB-Cat5e.pdf", output, records, "EX-00")
    with fitz.open(output) as doc:
        spans = _spans(doc[0])
        assert sum(s["text"] == CASES[0][1] for s in spans) == len(labels)
        assert [s["text"] for s in spans if s["text"] in labels] == labels
        for s in spans:
            if s["text"] in labels:
                assert s["size"] == pytest.approx(8.0)
                assert s["bbox"][2] < 190
                _assert_visible_ends(doc[0], s)
            if s["text"] == CASES[0][1]:
                assert s["origin"][0] == pytest.approx(200.4, abs=1.0)


@pytest.mark.parametrize("label, reason", [
    ("0" * 66, "65 character"),
    ("#" + "W" * 41, "width"),
    ("#00001234-R03_0001/07(中文)", "unsupported characters"),
])
def test_engine_rejects_unprintable_label_before_saving(tmp_path, label, reason):
    output = tmp_path / "invalid.pdf"
    with pytest.raises(ValueError, match=reason):
        edit_report(ASSETS / "M138-DE46-D-P-cross-LC.pdf", output,
                    [_record(label, "Link Validation")], "EX-00")
    assert not output.exists()


def test_carlito_width_boundary_and_extended_ascii_symbols_render_cleanly(tmp_path):
    output = tmp_path / "carlito-boundary.pdf"
    boundary_label = "#" + "W" * 40
    extended_label = "#R01[A,B]@rack_01/02"
    records = [
        _record(boundary_label, "Link Validation", 0),
        _record(extended_label, "Link Validation", 1),
    ]
    result = edit_report(
        ASSETS / "M138-DE46-D-P-cross-LC.pdf",
        output,
        records,
        "DE46_M140/B2.1_ZONE_0123456789AB",
    )
    assert result.records == 2
    with fitz.open(output) as doc:
        spans = _spans(doc[0])
        for expected in (boundary_label, extended_label):
            matched = [s for s in spans if s["text"] == expected]
            assert len(matched) == 1
            assert "Carlito" in matched[0]["font"]
            assert 5.5 <= matched[0]["size"] <= 8.0
            assert matched[0]["bbox"][2] <= 229.1
            _assert_visible_ends(doc[0], matched[0])
