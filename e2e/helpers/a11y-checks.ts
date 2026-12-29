/**
 * Static WCAG 2.2 AA checks that run inside the page (`page.evaluate`). Each function is serialised into the browser, so it
 * must not use anything from outside its own body. They only read the page: nothing here clicks, types or submits.
 * Moved from the audit scripts of the 2026-12-05 inspection (W1).
 */

/** 1.4.3: text that is below 4.5:1 (3:1 for large text) against what is behind it */
export function contrastFailures(): string[] {
  const cv = document.createElement('canvas');
  cv.width = cv.height = 1;
  const ctx = cv.getContext('2d', { willReadFrequently: true })!;
  const parse = (c: string): number[] => {
    ctx.clearRect(0, 0, 1, 1);
    ctx.fillStyle = '#000';
    ctx.fillStyle = c;
    ctx.fillRect(0, 0, 1, 1);
    const d = ctx.getImageData(0, 0, 1, 1).data;
    return [d[0]!, d[1]!, d[2]!, d[3]! / 255];
  };
  const blend = (fg: number[], bg: number[]) => {
    const a = fg[3]!;
    return [0, 1, 2].map(i => fg[i]! * a + bg[i]! * (1 - a)).concat(1);
  };
  const lum = (c: number[]) => {
    const f = (v: number) => {
      v /= 255;
      return v <= 0.03928 ? v / 12.92 : Math.pow((v + 0.055) / 1.055, 2.4);
    };
    return 0.2126 * f(c[0]!) + 0.7152 * f(c[1]!) + 0.0722 * f(c[2]!);
  };
  const ratio = (a: number[], b: number[]) => {
    const l1 = lum(a);
    const l2 = lum(b);
    return (Math.max(l1, l2) + 0.05) / (Math.min(l1, l2) + 0.05);
  };
  const visible = (el: Element) => {
    const r = el.getBoundingClientRect();
    if (r.width === 0 || r.height === 0) return false;
    const s = getComputedStyle(el);
    return s.visibility !== 'hidden' && s.display !== 'none';
  };
  const backdrop = (el: Element) => {
    const layers: number[][] = [];
    for (let n: Element | null = el; n; n = n.parentElement) {
      const c = parse(getComputedStyle(n).backgroundColor);
      if (c[3]! > 0) {
        layers.push(c);
        if (c[3]! >= 1) break;
      }
    }
    const opaque = layers.length > 0 && layers[layers.length - 1]![3]! >= 1;
    let bg = opaque ? layers.pop()! : parse('canvas');
    while (layers.length) bg = blend(layers.pop()!, bg);
    return bg;
  };
  const opacityOf = (el: Element) => {
    let o = 1;
    for (let n: Element | null = el; n; n = n.parentElement)
      o *= parseFloat(getComputedStyle(n).opacity);
    return o;
  };

  const fails: string[] = [];
  const seen = new Set<Element>();
  const walker = document.createTreeWalker(document.body, NodeFilter.SHOW_TEXT);
  for (let tn = walker.nextNode(); tn; tn = walker.nextNode()) {
    if (!tn.nodeValue?.trim()) continue;
    const el = tn.parentElement;
    if (!el || seen.has(el)) continue;
    seen.add(el);
    if (!visible(el)) continue;
    if (
      el.closest(
        '.sr-only,[aria-hidden="true"],script,style,noscript,nextjs-portal'
      )
    )
      continue;
    if (el.closest('[disabled],[aria-disabled="true"]')) continue;
    const r = el.getBoundingClientRect();
    if (r.width < 2 || r.height < 2) continue;
    const s = getComputedStyle(el);
    const bg = backdrop(el);
    const fg = parse(s.color);
    const fgOnBg = blend([fg[0]!, fg[1]!, fg[2]!, fg[3]! * opacityOf(el)], bg);
    const size = parseFloat(s.fontSize);
    const large =
      size >= 24 || (size >= 18.66 && parseInt(s.fontWeight) >= 700);
    const need = large ? 3 : 4.5;
    const got = ratio(fgOnBg, bg);
    if (got < need)
      fails.push(
        `${el.tagName.toLowerCase()} "${(el.textContent ?? '').trim().slice(0, 40)}" ${got.toFixed(2)} < ${need}`
      );
  }
  return fails;
}

/**
 * 2.5.8: a target smaller than 24x24 CSS px is fine inside a sentence, or when a 24px circle on its centre touches no
 * other target. A checkbox or radio counts with its label.
 */
export function smallTargetFailures(): string[] {
  const visible = (el: Element) => {
    const r = el.getBoundingClientRect();
    return (
      r.width > 0 &&
      r.height > 0 &&
      getComputedStyle(el).visibility !== 'hidden' &&
      !el.closest('.sr-only,nextjs-portal')
    );
  };
  const selector =
    'a[href],button:not([disabled]),input:not([type=hidden]):not([disabled]),select:not([disabled]),textarea:not([disabled]),summary,[role=button],[role=tab],[tabindex]:not([tabindex="-1"])';
  const all = [...document.querySelectorAll(selector)].filter(visible);
  const rects = all.map(e => ({ e, r: e.getBoundingClientRect() }));
  const out: string[] = [];
  for (const { e, r } of rects) {
    let { width: w, height: h } = r;
    if (
      (e as HTMLInputElement).labels?.length &&
      ['checkbox', 'radio'].includes((e as HTMLInputElement).type)
    ) {
      const lr = (e as HTMLInputElement).labels![0]!.getBoundingClientRect();
      w = Math.max(w, lr.width);
      h = Math.max(h, lr.height);
    }
    if (w >= 24 && h >= 24) continue;
    if (e.tagName === 'A' && getComputedStyle(e).display === 'inline') continue;
    const cx = r.left + r.width / 2;
    const cy = r.top + r.height / 2;
    const near = rects.filter(
      o =>
        o.e !== e &&
        !e.contains(o.e) &&
        !o.e.contains(e) &&
        Math.hypot(
          Math.max(o.r.left, Math.min(cx, o.r.right)) - cx,
          Math.max(o.r.top, Math.min(cy, o.r.bottom)) - cy
        ) < 12
    );
    if (near.length > 0)
      out.push(
        `${e.tagName.toLowerCase()} "${(e.getAttribute('aria-label') ?? e.textContent ?? '').trim().slice(0, 30)}" ${Math.round(w)}x${Math.round(h)} touches another target`
      );
  }
  return out;
}

/** 1.3.1, 2.4.1, 2.5.3, 4.1.2: one main, one h1, a name that contains the visible text, ids that exist */
export function structureFailures(): string[] {
  const out: string[] = [];
  const visible = (el: Element) => {
    const r = el.getBoundingClientRect();
    return (
      r.width > 0 &&
      r.height > 0 &&
      getComputedStyle(el).visibility !== 'hidden'
    );
  };
  const mains = document.querySelectorAll('main,[role=main]').length;
  if (mains !== 1) out.push(`${mains} main landmarks (want 1)`);
  const h1 = [
    ...document.querySelectorAll('h1,[role=heading][aria-level="1"]'),
  ].filter(visible).length;
  if (h1 !== 1) out.push(`${h1} h1 (want 1)`);

  // 2.5.3 label in name: an aria-label has to contain the text the person sees
  const norm = (s: string) =>
    s
      .normalize('NFKC')
      .toLowerCase()
      .replace(/[^\p{L}\p{N}]+/gu, ' ')
      .trim();
  // (a control with visible text: a nav, group or region is named by its aria-label and has no visible label of its own,
  // and the text inside a select is its options, not its label)
  const controls =
    'a[aria-label],button[aria-label],input[aria-label],textarea[aria-label],[role=button][aria-label],[role=link][aria-label],[role=tab][aria-label],[role=option][aria-label]';
  for (const el of document.querySelectorAll<HTMLElement>(controls)) {
    if (!visible(el)) continue;
    const seen = (el.innerText ?? '').trim().replace(/\s+/g, ' ');
    if (!seen) continue;
    const name = el.getAttribute('aria-label')!;
    if (!norm(name).includes(norm(seen)))
      out.push(
        `label in name: aria-label "${name}" does not contain "${seen.slice(0, 40)}"`
      );
  }

  // 4.1.2 the ids that aria-controls, aria-describedby and aria-labelledby name must exist
  for (const attr of ['aria-controls', 'aria-describedby', 'aria-labelledby']) {
    for (const el of document.querySelectorAll(`[${attr}]`)) {
      for (const id of (el.getAttribute(attr) ?? '')
        .split(/\s+/)
        .filter(Boolean))
        if (!document.getElementById(id))
          out.push(
            `${el.tagName.toLowerCase()} ${attr}="${id}" points at nothing`
          );
    }
  }
  return out;
}
