/* Which annotation a click lands on, and how its frame changes when a corner is dragged. Kept apart from the window so that it can be tested. */
export interface Box { x: number; y: number; width: number; height: number }
export interface Spot { page: number; index: number; type: string; rect: Box; replyTo?: number; filled?: boolean }

const MARKUP = ['Highlight', 'Underline', 'StrikeOut', 'Squiggly'];
const NEVER = ['Link', 'Widget', 'Popup'];
/** The kinds that can be dragged to another place. */
export const movable = (type: string) => !MARKUP.includes(type) && !NEVER.includes(type);
/** The kinds whose size can be changed. */
export const resizable = (type: string) => ['Square', 'Circle', 'Line', 'PolyLine', 'Polygon', 'Ink', 'Stamp', 'FreeText'].includes(type);
/** The kinds that keep their proportions when resized. */
export const keepsRatio = (type: string) => type === 'Stamp';

/**
 * The annotation under a point of a page (the one drawn last wins). An outline (an unfilled rectangle,
 * ellipse or polygon) is caught at its line only, so that what is inside it can still be reached.
 */
export function hitAnnotation(list: Spot[], page: number, x: number, y: number, slack = 4): Spot | undefined {
  for (let i = list.length - 1; i >= 0; i--) {
    const a = list[i], r = a.rect;
    if (a.page !== page || NEVER.includes(a.type) || a.replyTo !== undefined) continue;
    if (x < r.x - slack || x > r.x + r.width + slack || y < r.y - slack || y > r.y + r.height + slack) continue;
    const outline = ['Square', 'Circle', 'Polygon'].includes(a.type) && !a.filled && r.width > 30 && r.height > 30;
    if (outline) {
      const edge = Math.max(slack, 7);
      const inside = x > r.x + edge && x < r.x + r.width - edge && y > r.y + edge && y < r.y + r.height - edge;
      if (a.type === 'Circle') {
        // distance from the ellipse line, measured along the ray from the centre
        const cx = r.x + r.width / 2, cy = r.y + r.height / 2, k = Math.hypot((x - cx) / (r.width / 2), (y - cy) / (r.height / 2));
        if (Math.abs(k - 1) * Math.min(r.width, r.height) / 2 > edge) continue;
      } else if (inside) continue;
    }
    return a;
  }
  return undefined;
}

export type Corner = 'nw' | 'ne' | 'sw' | 'se';
/** The frame after one of its corners was dragged by (dx, dy): never smaller than `min`, proportions kept when asked. */
export function resizeBox(r: Box, corner: Corner, dx: number, dy: number, keep = false, min = 6): Box {
  const west = corner.includes('w'), north = corner.includes('n');
  let width = Math.max(min, r.width + (west ? -dx : dx)), height = Math.max(min, r.height + (north ? -dy : dy));
  if (keep && r.width > 0 && r.height > 0) {
    const ratio = r.width / r.height;
    width = Math.max(width, height * ratio);
    height = width / ratio;
    if (height < min) { height = min; width = min * ratio; }
  }
  return { x: west ? r.x + r.width - width : r.x, y: north ? r.y + r.height - height : r.y, width, height };
}

/** Where the next corner of a polygon being drawn ends it: back at the first corner, or a second click on the last one. */
export function polygonCloses(pts: [number, number][], x: number, y: number, near = 6): boolean {
  if (pts.length < 2) return false;
  const d = (p: [number, number]) => Math.hypot(p[0] - x, p[1] - y);
  return (pts.length >= 3 && d(pts[0]) <= near) || d(pts[pts.length - 1]) <= near / 2;
}
