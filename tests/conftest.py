import os
import sys
from pathlib import Path

import pytest

ADDON_DIR = Path(__file__).resolve().parent.parent / "xprinter_label"
sys.path.insert(0, str(ADDON_DIR))

import app as addon  # noqa: E402


class FakeClock:
    """Instant sleep: time only moves when the code under test sleeps."""

    def __init__(self):
        self.now = 1000.0
        self.sleeps = []

    def sleep(self, seconds):
        self.sleeps.append(seconds)
        self.now += max(0.0, seconds)

    def monotonic(self):
        return self.now


class FakeSession:
    """Stands in for the USB printer: every bulk write goes to a file."""

    def __init__(self, printer):
        self.printer = printer

    def __enter__(self):
        if self.printer.fail_on_write is not None and (
            len(self.printer.writes) + 1 == self.printer.fail_on_write
        ):
            raise addon.usb.core.USBError("Operation timed out")
        return self

    def write(self, payload):
        self.printer.writes.append(bytes(payload))
        with open(self.printer.log_path, "ab") as log:
            log.write(len(payload).to_bytes(4, "big") + bytes(payload))

    def read_status(self):
        if not self.printer.statuses:
            return None
        return self.printer.statuses.pop(0)

    def __exit__(self, *args):
        return False


class FakePrinter:
    def __init__(self, log_path):
        self.log_path = log_path
        self.writes = []
        self.statuses = []
        self.fail_on_write = None


@pytest.fixture
def printer(tmp_path, monkeypatch):
    fake = FakePrinter(tmp_path / "usb.bin")
    clock = FakeClock()
    monkeypatch.setattr(addon, "open_printer", lambda: FakeSession(fake))
    monkeypatch.setattr(addon, "printer_connected", lambda: True)
    monkeypatch.setattr(addon, "sleep", clock.sleep)
    monkeypatch.setattr(addon, "monotonic", clock.monotonic)
    monkeypatch.setattr(addon, "labels_since_pause", 0)
    monkeypatch.setattr(addon, "cooldown_until", 0.0)
    monkeypatch.setattr(addon, "status_supported", None)
    monkeypatch.setattr(addon, "SMALL_TEMPLATE_PATH", str(ADDON_DIR / "template.png"))
    monkeypatch.setattr(addon, "BUILTIN_TEMPLATE_DIR", ADDON_DIR / "templates")
    if font_path() is None:
        pytest.skip("no TrueType font for text labels (set XPRINTER_FONT_PATH)")
    monkeypatch.setattr(addon, "FONT_PATH", font_path())
    fake.clock = clock
    yield fake
    addon.job_queue.join()


@pytest.fixture
def client():
    addon.app.config["TESTING"] = True
    with addon.app.test_client() as test_client:
        yield test_client


FONT_CANDIDATES = [
    os.environ.get("XPRINTER_FONT_PATH", ""),
    "/usr/share/fonts/ttf-dejavu/DejaVuSans-Bold.ttf",
    "/usr/share/fonts/truetype/dejavu/DejaVuSans-Bold.ttf",
    "/System/Library/Fonts/Supplemental/Arial Bold.ttf",
    "/Library/Fonts/Arial Bold.ttf",
]


def font_path():
    for candidate in FONT_CANDIDATES:
        if candidate and Path(candidate).exists():
            return candidate
    return None


def find_font(size):
    from PIL import ImageFont

    path = font_path()
    return ImageFont.truetype(path, size) if path else ImageFont.load_default(size)
