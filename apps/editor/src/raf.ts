/*
 * A window that is minimised or fully covered gets no animation frames. pdf.js draws pages in steps
 * of one frame each, so everything that draws a page (reading a scan, OCR, a watched folder, a page
 * picture for the AI app) stood still until the window was looked at again. Here a frame that does
 * not come within a moment is given by a timer instead; a visible window is not affected.
 */
export interface FrameHost { requestAnimationFrame(cb: FrameRequestCallback): number; cancelAnimationFrame(id: number): void; setTimeout(fn: () => void, ms: number): unknown; clearTimeout(id: any): void; now(): number }

export function steadyFrames(host: FrameHost, wait = 120): Pick<FrameHost, 'requestAnimationFrame' | 'cancelAnimationFrame'> {
  const timers = new Map<number, unknown>();
  return {
    requestAnimationFrame(cb) {
      const once = (time: number) => { if (!timers.has(id)) return; host.clearTimeout(timers.get(id)); timers.delete(id); cb(time); };
      const id = host.requestAnimationFrame(once);
      timers.set(id, host.setTimeout(() => { host.cancelAnimationFrame(id); once(host.now()); }, wait));
      return id;
    },
    cancelAnimationFrame(id) { if (timers.has(id)) { host.clearTimeout(timers.get(id)); timers.delete(id); } host.cancelAnimationFrame(id); },
  };
}

if (typeof window !== 'undefined' && typeof window.requestAnimationFrame === 'function') {
  const raf = window.requestAnimationFrame.bind(window), caf = window.cancelAnimationFrame.bind(window);
  const s = steadyFrames({ requestAnimationFrame: raf, cancelAnimationFrame: caf, setTimeout: (fn, ms) => window.setTimeout(fn, ms), clearTimeout: (id) => window.clearTimeout(id), now: () => performance.now() });
  window.requestAnimationFrame = s.requestAnimationFrame; window.cancelAnimationFrame = s.cancelAnimationFrame;
}
