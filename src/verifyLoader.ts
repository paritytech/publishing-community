// The "verifying article" screen. The article's id starts scrambled and settles into the
// real id, left to right, as the steps go by; a two-part line under the status fills
// one part per step (fetch, signature). On success the id and line turn green, a
// check draws in, and the article replaces the screen.
//
// It fades in after a short delay (CSS), so a fast local load never flashes it, and the
// success flourish only plays when the loader was actually on screen.

const SVG_NS = 'http://www.w3.org/2000/svg';
const SHOWN_AFTER_MS = 180; // keep in step with .verify animation-delay
const SUCCESS_MS = 620;
const SCRAMBLE = 'abcdefghijklmnopqrstuvwxyz234567'; // base32, what a CID is written in
const FLICKER_MS = 55;

export type VerifyStep = 'fetching' | 'checking';
const STEPS: readonly VerifyStep[] = ['fetching', 'checking'];

const STEP_TEXT: Record<VerifyStep, string> = {
  fetching: 'Fetching the article',
  checking: 'Checking the signature',
};

// How much of the id is decoded while each step runs; the rest settles on success.
const DECODED_BY_STEP: Record<VerifyStep, number> = { fetching: 0.55, checking: 0.92 };

export interface VerifyLoader {
  readonly root: HTMLElement;
  step(step: VerifyStep): void;
  /** Plays the verified flourish if the loader was visible; resolves when it's done. */
  succeed(): Promise<void>;
}

/** The id as shown: long ids keep their start and end, which is what people compare. */
export function shortId(id: string): string {
  return id.length > 26 ? `${id.slice(0, 14)}…${id.slice(-8)}` : id;
}

function checkIcon(): SVGSVGElement {
  const svg = document.createElementNS(SVG_NS, 'svg');
  svg.setAttribute('viewBox', '0 0 20 20');
  svg.setAttribute('class', 'vload-check');
  svg.setAttribute('aria-hidden', 'true');
  const path = document.createElementNS(SVG_NS, 'path');
  path.setAttribute('d', 'M4.5 10.5l3.5 3.5 7.5-8');
  path.setAttribute('pathLength', '1');
  svg.append(path);
  return svg;
}

export function createVerifyLoader(subject: string): VerifyLoader {
  const started = performance.now();
  const reduced = matchMedia('(prefers-reduced-motion: reduce)').matches;
  const target = shortId(subject);

  const idText = document.createElement('span');
  idText.className = 'vload-id-text';
  const id = document.createElement('p');
  id.className = 'vload-id';
  id.title = subject;
  id.setAttribute('aria-label', subject);
  id.append(idText, checkIcon());

  const label = document.createElement('p');
  label.className = 'vload-step';
  label.textContent = STEP_TEXT.fetching;

  const bar = document.createElement('div');
  bar.className = 'vload-bar';
  bar.setAttribute('aria-hidden', 'true');
  const parts = STEPS.map(() => {
    const part = document.createElement('span');
    part.className = 'vload-part';
    bar.append(part);
    return part;
  });
  parts[0].classList.add('active');

  const root = document.createElement('main');
  root.className = 'vload';
  root.setAttribute('aria-busy', 'true');
  root.setAttribute('aria-live', 'polite');
  root.append(id, label, bar);

  // ---- decoding the id ----
  // Characters left of `shown` are real; the rest flicker through base32. "…" never scrambles.
  let goal = reduced ? 1 : DECODED_BY_STEP.fetching;
  let shown = reduced ? target.length : 0;
  let lastFlicker = 0;
  let frame = 0;
  const random = () => SCRAMBLE[Math.floor(Math.random() * SCRAMBLE.length)];
  const paint = (scramble: boolean) => {
    const n = Math.floor(shown);
    let out = target.slice(0, n);
    for (let i = n; i < target.length; i++) out += target[i] === '…' ? '…' : scramble ? random() : idText.textContent?.[i] ?? random();
    idText.textContent = out;
  };
  paint(true);
  let rate = 0.06; // share of the remaining gap closed per frame
  let settled: (() => void) | null = null;
  const tick = (now: number) => {
    if (!root.isConnected) return; // replaced (error, navigation): stop
    const want = goal * target.length;
    // Ease toward the goal: quick when far behind, slow as it gets close.
    shown = Math.min(want, shown + Math.max(0.04, (want - shown) * rate));
    const flicker = now - lastFlicker > FLICKER_MS;
    if (flicker) lastFlicker = now;
    paint(flicker);
    if (Math.floor(shown) < target.length) frame = requestAnimationFrame(tick);
    else settled?.();
  };
  if (!reduced) frame = requestAnimationFrame(tick);
  const decodeTo = (fraction: number) => {
    if (reduced) return;
    goal = Math.max(goal, fraction);
    cancelAnimationFrame(frame);
    frame = requestAnimationFrame(tick);
  };

  // ---- status line and steps ----
  const swapLabel = (text: string) => {
    label.classList.remove('vload-step-in');
    void label.offsetWidth; // restart the animation
    label.textContent = text;
    label.classList.add('vload-step-in');
  };
  let current = 0;
  const advanceTo = (index: number) => {
    for (let i = current; i < index; i++) {
      parts[i].classList.remove('active');
      parts[i].classList.add('done');
    }
    if (index < parts.length) parts[index].classList.add('active');
    current = index;
  };

  return {
    root,
    step(step) {
      const index = STEPS.indexOf(step);
      if (index <= current) return;
      advanceTo(index);
      decodeTo(DECODED_BY_STEP[step]);
      swapLabel(STEP_TEXT[step]);
    },
    succeed() {
      advanceTo(parts.length);
      const visible = performance.now() - started > SHOWN_AFTER_MS + 120;
      if (!visible || !root.isConnected || reduced) {
        cancelAnimationFrame(frame);
        return Promise.resolve();
      }
      // Settle the rest of the id quickly, then mark it verified.
      root.setAttribute('aria-busy', 'false');
      return new Promise<void>((resolve) => {
        settled = () => {
          settled = null;
          root.classList.add('verified');
          swapLabel('Verified');
          setTimeout(resolve, SUCCESS_MS);
        };
        setTimeout(resolve, SUCCESS_MS + 800); // never hang if the screen goes away mid-settle
        rate = 0.3;
        decodeTo(1);
      });
    },
  };
}
