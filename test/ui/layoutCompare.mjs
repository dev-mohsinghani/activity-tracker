// Copied from the portal (items-vuejs test/e2e/layoutCompare.mjs).
// Compares a page with the design element by element: every control or region
// (by role or tag) and every piece of text, each with its box measured from an
// origin element. Wrapper elements the design tool adds around text don't
// count, so only what you see is compared.

// roots: CSS selectors of the parts to compare, "h1:<text>" for the page
// title holding that text, or "page:<text>" for that title's row and every
// element after it (the whole page body). origin: a CSS selector or "h1:<text>".
export const layoutOf = (page, roots, origin) =>
  page.evaluate(
    ({ roots, origin }) => {
      // Parts the portal adds that the design doesn't have (e.g. days off).
      document.querySelectorAll("[data-not-in-design]").forEach((e) => (e.style.display = "none"));
      const pick = (sel) =>
        sel.startsWith("h1:")
          ? [...document.querySelectorAll("h1")].find((h) => h.textContent.includes(sel.slice(3)))
          : document.querySelector(sel);
      const o = pick(origin).getBoundingClientRect();
      const box = (r) => `@${Math.round(r.x - o.x)},${Math.round(r.y - o.y)} ${Math.round(r.width)}x${Math.round(r.height)}`;
      const KEEP = new Set(["button", "input", "label", "svg", "p", "a", "section", "aside"]);
      const out = [];
      const expand = (sel) => {
        if (!sel.startsWith("page:")) return [pick(sel)];
        const head = pick(`h1:${sel.slice(5)}`)?.parentElement;
        const list = [];
        for (let e = head; e; e = e.nextElementSibling) list.push(e);
        return list;
      };
      for (const root of roots.flatMap(expand)) {
        if (!root) {
          out.push("(missing)");
          continue;
        }
        for (const el of [root, ...root.querySelectorAll("*")]) {
          if (el.closest('[tabindex="-1"][aria-label^="Close"]')) continue;
          const role = el.getAttribute("role");
          if (!role && !KEEP.has(el.tagName.toLowerCase())) continue;
          const r = el.getBoundingClientRect();
          if (!r.width || !r.height) continue;
          out.push(`${role || el.tagName.toLowerCase()} ${box(r)}`);
        }
        // Text: what it says (all of it, spaces dropped), then where each line
        // of it sits. Pieces that touch on the same line are joined, so "·" +
        // "4" and "· 4" read the same, and wrapped text is measured per line.
        let said = "";
        const lines = [];
        const walk = document.createTreeWalker(root, NodeFilter.SHOW_TEXT);
        for (let n = walk.nextNode(); n; n = walk.nextNode()) {
          if (!n.textContent.trim()) {
            // A lone space between two pieces joins them (it isn't a line).
            const range = document.createRange();
            range.selectNodeContents(n);
            const prev = lines[lines.length - 1];
            for (const r of range.getClientRects()) {
              if (prev && r.width > 0 && Math.abs(prev.y - r.y) < 1 && Math.abs(r.x - prev.right) <= 1) prev.right = r.right;
            }
            continue;
          }
          // Text that can be cut off with "…" is measured by its box.
          let clip = n.parentElement;
          for (let k = 0; k < 2 && clip && getComputedStyle(clip).textOverflow !== "ellipsis"; k++) clip = clip.parentElement;
          const range = document.createRange();
          range.selectNodeContents(n);
          const rects = (clip && getComputedStyle(clip).textOverflow === "ellipsis" ? [clip.getBoundingClientRect()] : [...range.getClientRects()]).filter((r) => r.width > 0);
          if (!rects.length) continue;
          said += n.textContent.replace(/\s+/g, "");
          for (const r of rects) {
            const prev = lines[lines.length - 1];
            if (prev && Math.abs(prev.y - r.y) < 1 && Math.abs(prev.h - r.height) < 1 && Math.abs(r.x - prev.right) <= 1) prev.right = r.right;
            else lines.push({ x: r.x, y: r.y, h: r.height, right: r.right });
          }
        }
        out.push(`text: ${said}`);
        for (const r of lines) out.push(`"line" ${box({ x: r.x, y: r.y, width: r.right - r.x, height: r.h })}`);
      }
      return out;
    },
    { roots, origin },
  );

// The first differences, readable.
export const diffLines = (mine, design, max = 25) => {
  const lines = [];
  for (let i = 0; i < Math.max(mine.length, design.length) && lines.length < max; i++) {
    if (mine[i] !== design[i]) lines.push(`#${i}\n  design: ${design[i]}\n  mine:   ${mine[i]}`);
  }
  return lines.join("\n");
};

// Differences between two layouts. Text widths may differ by 1px: the design
// tool splits text into pieces, and text shaped in pieces can round 1px wider
// or narrower. Controls and positions must match exactly.
export const layoutDiffs = (mine, design, max = 25) => {
  const nums = (l) => (l.match(/@(-?\d+),(-?\d+) (\d+)x(\d+)$/) || []).slice(1).map(Number);
  const same = (a, b) => {
    if (a === b) return true;
    if (!a || !b || !a.startsWith('"') || a.replace(/@.*$/, "") !== b.replace(/@.*$/, "")) return false;
    const [x1, y1, w1, h1] = nums(a);
    const [x2, y2, w2, h2] = nums(b);
    return x1 === x2 && y1 === y2 && h1 === h2 && Math.abs(w1 - w2) <= 1;
  };
  const lines = [];
  for (let i = 0; i < Math.max(mine.length, design.length) && lines.length < max; i++) {
    if (!same(mine[i], design[i])) lines.push(`#${i}\n  design: ${design[i]}\n  mine:   ${mine[i]}`);
  }
  return lines;
};
