'use strict';

/* Works out where the window opens: where it was last time, but always on a screen. */

const DEFAULT_SIZE = { width: 1400, height: 900 };
const MIN_SIZE = { width: 1024, height: 640 };

function overlap(a, b) {
  const w = Math.min(a.x + a.width, b.x + b.width) - Math.max(a.x, b.x);
  const h = Math.min(a.y + a.height, b.y + b.height) - Math.max(a.y, b.y);
  return w > 0 && h > 0 ? w * h : 0;
}

const clamp = (n, lo, hi) => Math.min(Math.max(n, lo), hi);

/**
 * @param saved    { x, y, width, height, maximized } from last time, or anything invalid
 * @param areas    work areas of all displays (screen minus taskbar), the primary one first
 */
function initialBounds(saved, areas) {
  const valid = saved && ['x', 'y', 'width', 'height'].every((k) => Number.isFinite(saved[k])) &&
    saved.width > 0 && saved.height > 0;
  const best = valid
    ? areas.reduce((a, b) => (overlap(saved, b) > overlap(saved, a) ? b : a))
    : areas[0];
  const onScreen = valid && overlap(saved, best) > 0;
  const area = onScreen ? best : areas[0];

  const minWidth = Math.min(MIN_SIZE.width, area.width);
  const minHeight = Math.min(MIN_SIZE.height, area.height);
  const width = Math.round(clamp(valid ? saved.width : DEFAULT_SIZE.width, minWidth, area.width));
  const height = Math.round(clamp(valid ? saved.height : DEFAULT_SIZE.height, minHeight, area.height));
  const x = onScreen ? clamp(saved.x, area.x, area.x + area.width - width) : area.x + (area.width - width) / 2;
  const y = onScreen ? clamp(saved.y, area.y, area.y + area.height - height) : area.y + (area.height - height) / 2;
  return {
    x: Math.round(x), y: Math.round(y), width, height, minWidth, minHeight,
    maximized: Boolean(valid && saved.maximized),
  };
}

module.exports = { initialBounds };
