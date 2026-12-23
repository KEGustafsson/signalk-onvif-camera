export interface TileLayout {
  columns: number;
  tileWidth: number;
}

const GAP = 12;
const ASPECT_RATIO = 16 / 9;
const MIN_TILE_WIDTH = 240;
/** On a narrow screen, tiles as wide as the screen are better than seeing all at once. */
const MIN_NARROW_TILE_SHARE = 0.75;

/** Makes tiles as large as possible without scrolling, unless they would get too small. */
export function getTileLayout(count: number, width: number, height: number): TileLayout {
  const getWidth = (columns: number): number => (width - GAP * (columns - 1)) / columns;
  let best: TileLayout = { columns: 1, tileWidth: 0 };
  for (let columns = 1; columns <= count; columns++) {
    const rows = Math.ceil(count / columns);
    const tileWidth = Math.floor(Math.min(getWidth(columns), ((height - GAP * (rows - 1)) / rows) * ASPECT_RATIO));
    if (tileWidth > best.tileWidth) {
      best = { columns, tileWidth };
    }
  }
  const fitting = Math.max(1, Math.floor((width + GAP) / (MIN_TILE_WIDTH + GAP)));
  if (best.tileWidth >= (fitting === 1 ? width * MIN_NARROW_TILE_SHARE : MIN_TILE_WIDTH)) {
    return best;
  }
  const columns = Math.max(1, Math.min(count, fitting));
  return { columns, tileWidth: Math.floor(getWidth(columns)) };
}
