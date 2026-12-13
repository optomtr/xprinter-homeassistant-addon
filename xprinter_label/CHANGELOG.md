# Changelog

## 1.8.0

- Serial printing up to 200 copies (was 20). A job is sent in portions: one
  bitmap per portion followed by one `PRINT 1,1` per label, and the next
  portion is sent only after the printer has finished the previous one
  (`<ESC>!?` status over USB, otherwise the time the labels need at the
  configured speed). Before, every copy repeated the full bitmap inside a
  single USB transfer (20 labels 60x100 = 960 KB); the printer could not take
  it within the 10 s USB timeout, the transfer was cut in the middle of a
  bitmap and printing stopped.
- Cooling pause (`pause_every` / `pause_seconds`) is kept: it now happens
  between portions.
- Print answers carry `job_id`, `state`, `sent`, `printed`, `portions`.
  New `GET /jobs/<job_id>` and `GET /jobs` show progress and errors
  (for example `out of labels`).
- File printing quality: images are scaled in grayscale with LANCZOS to the
  exact size in printer dots and binarized last (before, the image was
  thresholded first and the 1-bit image was then resized with NEAREST, which
  broke thin strokes and made edges jagged). PDFs are rasterized by poppler
  directly at the label size in dots.
- New `mode` parameter for files: `text` (default, sharp threshold) or `photo`
  (Floyd-Steinberg dithering for photos). `invert_image` is accepted as an
  alias of `invert`.
