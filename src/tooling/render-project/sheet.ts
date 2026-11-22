/**
 * VN162 — the contact sheet: N frames, each box-filtered down to one cell, tiled row-major
 * on a black ground with a gutter. The sheet is filled cell by cell as frames arrive, so
 * no frame is held after it is placed.
 */

export interface SheetLayout {
  readonly count: number;
  readonly cols: number;
  readonly rows: number;
  readonly cellWidth: number;
  readonly cellHeight: number;
  readonly gutter: number;
  readonly width: number;
  readonly height: number;
}

export function sheetLayout(count: number, frameWidth: number, frameHeight: number, cellWidth: number, cols?: number, gutter = 4): SheetLayout {
  const columns = Math.max(1, Math.min(count, cols ?? Math.ceil(Math.sqrt(count))));
  const rows = Math.ceil(count / columns);
  const width = Math.max(1, Math.min(cellWidth, frameWidth));
  const height = Math.max(1, Math.round((width * frameHeight) / frameWidth));
  return {
    count,
    cols: columns,
    rows,
    cellWidth: width,
    cellHeight: height,
    gutter,
    width: columns * width + (columns + 1) * gutter,
    height: rows * height + (rows + 1) * gutter,
  };
}

/** Timeline frames of `count` evenly spaced samples over `[first, last]` (inclusive), centred in their spans. */
export function sheetFrames(first: number, last: number, count: number): number[] {
  const span = last - first + 1;
  return Array.from({ length: count }, (_, index) => first + Math.min(span - 1, Math.floor(((index + 0.5) * span) / count)));
}

export interface ContactSheet {
  readonly layout: SheetLayout;
  readonly data: Uint8Array;
  place(index: number, rgba: Uint8Array, frameWidth: number, frameHeight: number): void;
}

export function createContactSheet(layout: SheetLayout): ContactSheet {
  const data = new Uint8Array(layout.width * layout.height * 4);
  for (let index = 3; index < data.length; index += 4) data[index] = 255;
  return {
    layout,
    data,
    place(index, rgba, frameWidth, frameHeight) {
      if (index < 0 || index >= layout.count) throw new RangeError(`Sheet cell ${String(index)} is outside 0..${String(layout.count - 1)}.`);
      const col = index % layout.cols;
      const row = Math.floor(index / layout.cols);
      const left = layout.gutter + col * (layout.cellWidth + layout.gutter);
      const top = layout.gutter + row * (layout.cellHeight + layout.gutter);
      for (let y = 0; y < layout.cellHeight; y += 1) {
        const y0 = Math.floor((y * frameHeight) / layout.cellHeight);
        const y1 = Math.max(y0 + 1, Math.floor(((y + 1) * frameHeight) / layout.cellHeight));
        for (let x = 0; x < layout.cellWidth; x += 1) {
          const x0 = Math.floor((x * frameWidth) / layout.cellWidth);
          const x1 = Math.max(x0 + 1, Math.floor(((x + 1) * frameWidth) / layout.cellWidth));
          let r = 0;
          let g = 0;
          let b = 0;
          for (let sy = y0; sy < y1; sy += 1) {
            for (let sx = x0; sx < x1; sx += 1) {
              const at = (sy * frameWidth + sx) * 4;
              r += rgba[at] as number;
              g += rgba[at + 1] as number;
              b += rgba[at + 2] as number;
            }
          }
          const n = (y1 - y0) * (x1 - x0);
          const out = ((top + y) * layout.width + left + x) * 4;
          data[out] = Math.round(r / n);
          data[out + 1] = Math.round(g / n);
          data[out + 2] = Math.round(b / n);
          data[out + 3] = 255;
        }
      }
    },
  };
}
