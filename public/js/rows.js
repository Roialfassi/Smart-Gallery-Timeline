'use strict';

/*
 * How photos are divided into rows. Pure arithmetic, so that it can be tested on its own
 * (test/rows.test.js).
 */
const Rows = (function () {
  const LOWEST = 0.62; // of the wanted height
  const HIGHEST = 1.5;

  /**
   * Divide photos `from`..`end` into rows of about `target` height that fill `width`.
   * All rows are chosen together, the way a typesetter breaks a paragraph into lines, so
   * that no photo is left alone at the end if the rows before it can make room.
   *
   * Calls `row(first, height)` for each row, first to last. `shapes` are aspect ratios × 100.
   */
  function divide(shapes, from, end, { width, target, gap }, row) {
    const n = end - from;
    if (n <= 0) return;
    const cost = new Float64Array(n + 1).fill(Infinity); // cheapest way to place the first i photos
    const back = new Int32Array(n + 1); // where the last of those rows begins
    const height = new Float32Array(n + 1);
    cost[0] = 0;
    for (let i = 0; i < n; i++) {
      let sum = 0;
      for (let j = i + 1; j <= n; j++) {
        sum += shapes[from + j - 1] / 100;
        let h = (width - gap * (j - i - 1)) / sum;
        let c;
        if (h > target * HIGHEST) {
          if (j < n && j - i < 40) continue; // too few photos to be a row
          // The end of the list: keep the normal height and stop early.
          const empty = 1 - (target * sum + gap * (j - i - 1)) / width;
          c = 0.05 + 0.5 * empty * empty + (j - i === 1 && n > 1 ? 0.35 : 0);
          h = target;
        } else {
          const off = Math.log(h / target);
          c = off * off;
          if (h < target * LOWEST) c += 1; // only when nothing else fits, e.g. a panorama
        }
        if (cost[i] + c < cost[j]) { cost[j] = cost[i] + c; back[j] = i; height[j] = h; }
        if (h < target * LOWEST) break;
      }
    }
    const ends = [];
    for (let j = n; j > 0; j = back[j]) ends.push(j);
    for (let k = ends.length - 1; k >= 0; k--) row(from + back[ends[k]], height[ends[k]]);
  }

  /**
   * Width a group takes when all its photos fit in one row that ends early, or 0 when it
   * needs the full width. Such small groups can stand side by side.
   */
  function shortWidth(shapes, from, end, { width, target, gap }) {
    let sum = 0;
    for (let i = from; i < end; i++) {
      sum += shapes[i] / 100;
      if (sum * target > width * 0.6) return 0;
    }
    return target * sum + gap * (end - from - 1);
  }

  return { divide, shortWidth };
})();
if (typeof module !== 'undefined') module.exports = Rows;
