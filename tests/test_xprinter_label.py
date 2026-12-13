"""Xprinter Label: batch printing and file print quality.

Run: python -m pytest tests -q   (needs Flask, Pillow, PyUSB, qrcode, pytest;
poppler-utils for the PDF test). No printer needed: USB is a fake that writes
every bulk transfer to a file.
"""
import base64
import io
import re
import shutil

import pytest
from PIL import Image, ImageDraw

from conftest import addon, find_font

LARGE = addon.PROFILES["large_60x100"]
SMALL = addon.PROFILES["small_30x20"]


def bitmaps(payload):
    """All BITMAP blocks of a TSPL payload as (width_bytes, height, data)."""
    found = []
    for match in re.finditer(rb"BITMAP 0,0,(\d+),(\d+),0,", payload):
        width_bytes, height = int(match.group(1)), int(match.group(2))
        start = match.end()
        found.append((width_bytes, height, payload[start : start + width_bytes * height]))
    return found


def prints(payload):
    return payload.count(b"PRINT 1,1\r\n")


def cooling_pauses(printer, seconds):
    return sum(1 for value in printer.clock.sleeps if abs(value - seconds) < 1e-6)


def run(client, path, body):
    response = client.post(path, json=body)
    addon.job_queue.join()
    return response


def job_state(client, job_id):
    return client.get(f"/jobs/{job_id}").get_json()


def png_b64(image):
    output = io.BytesIO()
    image.save(output, format="PNG")
    return base64.b64encode(output.getvalue()).decode("ascii")


# ---------------------------------------------------------------- batches


def test_60_large_labels_send_one_bitmap_per_portion(printer, client):
    response = run(
        client,
        "/print-text",
        {"text": "BMS", "profile": "large_60x100", "copies": 60,
         "pause_every": 10, "pause_seconds": 20},
    )
    assert response.status_code == 200, response.get_json()
    body = response.get_json()
    assert body["ok"] is True and body["copies"] == 60

    assert len(printer.writes) == 6
    for payload in printer.writes:
        assert len(bitmaps(payload)) == 1
        assert prints(payload) == 10
        assert len(payload) < 50_000
    assert sum(prints(p) for p in printer.writes) == 60
    # The old code put 60 bitmaps (2.9 MB) into one USB transfer.
    assert sum(len(bitmaps(p)) for p in printer.writes) == 6

    # Cooling pause of 20 s between every portion of 10.
    assert cooling_pauses(printer, 20) == 5
    state = job_state(client, body["job_id"])
    assert state["state"] == "done"
    assert state["printed"] == 60 and state["portions"] == 6


def test_usb_log_file_has_the_same_packets(printer, client):
    run(client, "/print-text", {"text": "X", "profile": "large_60x100", "copies": 25,
                                "pause_every": 10, "pause_seconds": 5})
    raw = printer.log_path.read_bytes()
    sizes = []
    while raw:
        size = int.from_bytes(raw[:4], "big")
        sizes.append(size)
        raw = raw[4 + size :]
    assert sizes == [len(p) for p in printer.writes]
    assert len(sizes) == 3 and max(sizes) < 50_000


def test_60_small_qr_labels(printer, client):
    response = run(client, "/print", {"text": "U-1A2B", "qr": "U-1A2B", "copies": 60})
    assert response.status_code == 200
    assert sum(prints(p) for p in printer.writes) == 60
    assert all(len(bitmaps(p)) == 1 for p in printer.writes)
    assert sum(len(p) for p in printer.writes) < 40_000  # was 290 KB


def test_copies_limit_is_200(printer, client):
    ok = run(client, "/print-text", {"text": "A", "copies": 200, "pause_every": 0})
    assert ok.status_code == 200
    assert sum(prints(p) for p in printer.writes) == 200
    too_many = client.post("/print-text", json={"text": "A", "copies": 201})
    assert too_many.status_code == 400
    assert "200" in too_many.get_json()["error"]
    assert client.post("/print-text", json={"text": "A", "copies": 0}).status_code == 400


def test_without_pauses_portions_are_20(printer, client):
    run(client, "/print-text", {"text": "A", "copies": 45, "pause_every": 0})
    assert [prints(p) for p in printer.writes] == [20, 20, 5]
    assert cooling_pauses(printer, 20) == 0


def test_pause_counter_continues_across_requests(printer, client):
    body = {"text": "A", "copies": 7, "pause_every": 10, "pause_seconds": 20}
    run(client, "/print-text", body)
    run(client, "/print-text", body)
    assert [prints(p) for p in printer.writes] == [7, 3, 4]
    assert cooling_pauses(printer, 20) == 1


def test_usb_failure_mid_job_is_reported(printer, client):
    printer.fail_on_write = 3
    response = run(client, "/print-text", {"text": "A", "profile": "large_60x100",
                                           "copies": 60, "pause_every": 10,
                                           "pause_seconds": 1})
    assert response.status_code == 200  # first portion reached the printer
    state = job_state(client, response.get_json()["job_id"])
    assert state["state"] == "error"
    assert state["printed"] == 20 and "timed out" in state["error"]


def test_printer_failure_on_first_portion_is_503(printer, client):
    printer.fail_on_write = 1
    response = run(client, "/print-text", {"text": "A", "copies": 5})
    assert response.status_code == 503


def test_printer_missing_is_503(printer, client, monkeypatch):
    monkeypatch.setattr(addon, "printer_connected", lambda: False)
    response = client.post("/print-text", json={"text": "A", "copies": 5})
    assert response.status_code == 503
    assert printer.writes == []


def test_status_poll_waits_for_printing_to_finish(printer, client):
    printer.statuses = [0x20, 0x20, 0x20, 0x00]
    response = run(client, "/print-text", {"text": "A", "copies": 3, "pause_every": 0})
    assert job_state(client, response.get_json()["job_id"])["state"] == "done"
    assert addon.status_supported is True


def test_status_out_of_labels_stops_the_job(printer, client):
    printer.statuses = [0x20] + [0x04] * 3
    response = run(client, "/print-text", {"text": "A", "copies": 30,
                                           "pause_every": 10, "pause_seconds": 1})
    state = job_state(client, response.get_json()["job_id"])
    assert state["state"] == "error" and "out of labels" in state["error"]
    assert len(printer.writes) == 1  # remaining portions were not sent


def test_printer_stuck_in_pause_does_not_hang_the_queue(printer, client):
    printer.statuses = [0x10] * 500
    response = run(client, "/print-text", {"text": "A", "copies": 2, "pause_every": 0})
    assert job_state(client, response.get_json()["job_id"])["state"] == "done"
    assert len(printer.statuses) > 400  # gave up at the deadline (~1 min)


def test_bitmap_polarity_unchanged():
    image = Image.new("1", (LARGE.width_dots, LARGE.height_dots), 1)
    image.putpixel((0, 0), 0)
    data = addon.image_to_bitmap(image, LARGE)
    assert data[0] == 0x7F and data[1] == 0xFF  # large: bit 1 = white
    image = Image.new("1", (SMALL.width_dots, SMALL.height_dots), 1)
    image.putpixel((0, 0), 0)
    data = addon.image_to_bitmap(image, SMALL)
    assert data[0] == 0x80 and data[1] == 0x00  # small: bit 1 = black (legacy)


# ---------------------------------------------------------------- quality


def thin_lines_source(scale=3):
    """3x-resolution artwork: diagonal and vertical hairlines (~0.7 dot)."""
    width, height = LARGE.width_dots * scale, LARGE.height_dots * scale
    image = Image.new("RGB", (width, height), "white")
    draw = ImageDraw.Draw(image)
    for i in range(8):
        x = 60 + i * 160
        draw.line([(x, 100), (x + 600, 2200)], fill="black", width=2)
        draw.line([(x + 40, 100), (x + 40, 2200)], fill="black", width=2)
    return image


def test_thin_strokes_stay_unbroken():
    label = addon.make_file_label(
        base64.b64decode(png_b64(thin_lines_source())), "a.png", "image/png",
        LARGE, "contain", False, True, 180,
    )
    assert label.size == (LARGE.width_dots, LARGE.height_dots)
    # Each vertical hairline must be present on every row it spans.
    pixels = label.load()
    for i in range(8):
        x = round((60 + i * 160 + 40 + 1) / 3)
        rows = range(round(120 / 3), round(2180 / 3))
        hit = sum(1 for y in rows if any(pixels[x + dx, y] == 0 for dx in (-1, 0, 1)))
        assert hit == len(rows), f"line {i}: {hit}/{len(rows)} rows"


def mismatch(a, b):
    a_px, b_px = a.load(), b.load()
    ink = diff = 0
    for y in range(a.height):
        for x in range(a.width):
            ink += b_px[x, y] == 0
            diff += a_px[x, y] != b_px[x, y]
    return diff / max(1, ink)


def test_text_edges_follow_the_artwork():
    """Owner's PNG is 972x1619 -> 480x800 (x0.49, not an integer step)."""
    source = Image.new("RGB", (972, 1619), "white")
    draw = ImageDraw.Draw(source)
    font = find_font(36)
    for row, line in enumerate(["Менеджер проекта: 50 577 77 57",
                                "Руководство: 80 800 03 38",
                                "Питание 10-дюймового планшета"]):
        draw.text((30, 200 + row * 80), line, fill="black", font=font)
    label = addon.make_file_label(
        base64.b64decode(png_b64(source)), "t.png", "image/png",
        LARGE, "contain", False, True, 128,
    )
    gray = addon.to_grayscale(source)
    # Reference: share of ink that falls into each printer dot.
    truth = gray.resize(label.size, Image.Resampling.BOX).point(
        lambda p: 0 if p < 128 else 255, "1")
    # Before 1.8.0: threshold at source size, then 1-bit resize (= NEAREST).
    old = addon.binarize(gray, 128).resize(label.size)
    error, old_error = mismatch(label, truth), mismatch(old, truth)
    print(f"text edges: new {error:.1%}, before 1.8.0 {old_error:.1%}")
    assert error < 0.25, f"{error:.1%} of ink pixels differ from the artwork"
    assert error < old_error * 0.75, f"new {error:.1%} vs old {old_error:.1%}"


def test_text_mode_has_no_dither_grain_photo_mode_does():
    source = Image.new("L", (LARGE.width_dots * 2, LARGE.height_dots * 2), 255)
    ImageDraw.Draw(source).rectangle([200, 200, 700, 700], fill=120)
    ImageDraw.Draw(source).rectangle([200, 900, 700, 1300], fill=230)
    ImageDraw.Draw(source).rectangle([0, 0, 20, 20], fill=0)  # pin autocontrast
    data = base64.b64decode(png_b64(source))

    def ink(label, box):
        crop = label.crop(box)
        return sum(1 for p in crop.getdata() if p == 0) / (crop.width * crop.height)

    sharp = addon.make_file_label(data, "g.png", "image/png", LARGE, "stretch", False, True, 180)
    assert ink(sharp, (110, 110, 340, 340)) == 1.0  # mid-grey -> solid black
    assert ink(sharp, (110, 460, 340, 640)) == 0.0  # light grey -> clean white

    photo = addon.make_file_label(data, "g.png", "image/png", LARGE, "stretch",
                                  False, True, 180, photo=True)
    assert 0.3 < ink(photo, (110, 110, 340, 340)) < 0.7


def test_preview_is_exactly_what_is_printed(printer, client):
    source = thin_lines_source(2).resize((960, 1600))
    ImageDraw.Draw(source).text((40, 40), "BMS 50 577 77 57", fill="black", font=find_font(80))
    body = {"file_base64": png_b64(source), "filename": "p.png", "content_type": "image/png",
            "profile": "large_60x100", "full_bleed": True, "threshold": 170}
    preview = client.post("/preview-file", json=body)
    assert preview.status_code == 200 and preview.mimetype == "image/png"
    preview_image = Image.open(io.BytesIO(preview.data)).convert("L")

    run(client, "/print-file", {**body, "copies": 2})
    width_bytes, height, data = bitmaps(printer.writes[0])[0]
    assert (width_bytes * 8, height) == preview_image.size
    printed = Image.frombytes("1", (width_bytes * 8, height), data)  # bit 1 = white
    assert list(printed.convert("L").getdata()) == list(preview_image.getdata())


def test_invert_image_alias_from_erp(printer, client):
    source = Image.new("L", (480, 800), 255)
    body = {"file_base64": png_b64(source), "profile": "large_60x100", "full_bleed": True}
    plain = client.post("/preview-file", json=body)
    inverted = client.post("/preview-file", json={**body, "invert_image": True})
    assert Image.open(io.BytesIO(plain.data)).getpixel((240, 400)) == 255
    assert Image.open(io.BytesIO(inverted.data)).getpixel((240, 400)) == 0


@pytest.mark.skipif(not shutil.which("pdftoppm") or not shutil.which("pdfinfo"),
                    reason="poppler-utils not installed")
def test_pdf_is_rasterized_straight_to_printer_dots(tmp_path):
    source = thin_lines_source(3)
    pdf = io.BytesIO()
    # 60x100 mm page: 1440x2400 px at 609.6 dpi.
    source.save(pdf, format="PDF", resolution=8 * 25.4 * 3)
    data = pdf.getvalue()
    pdf_path = tmp_path / "page.pdf"
    pdf_path.write_bytes(data)
    width_pt, height_pt = addon.pdf_page_size(pdf_path)
    assert abs(width_pt - 60 / 25.4 * 72) < 0.5 and abs(height_pt - 100 / 25.4 * 72) < 0.5

    rendered = addon.render_pdf_first_page(data, LARGE.width_dots, LARGE.height_dots)
    assert rendered.size == (LARGE.width_dots, LARGE.height_dots)
    from_pdf = addon.make_file_label(data, "p.pdf", "application/pdf", LARGE,
                                     "contain", False, True, 180)
    from_png = addon.make_file_label(base64.b64decode(png_b64(source)), "p.png",
                                     "image/png", LARGE, "contain", False, True, 180)
    assert mismatch(from_pdf, from_png) < 0.15
