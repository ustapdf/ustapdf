/* Measuring on a page: lengths and areas in points, shown in the user's unit at a drawing scale. No DOM here. */
import { UNITS, type Unit } from './units';

export type Pt = [number, number];
export const distance = (a: Pt, b: Pt) => Math.hypot(b[0] - a[0], b[1] - a[1]);
/** Length of a path through the points; closed adds the way back to the first one. */
export function pathLength(pts: Pt[], closed = false): number {
  let s = 0;
  for (let i = 1; i < pts.length; i++) s += distance(pts[i - 1], pts[i]);
  return closed && pts.length > 2 ? s + distance(pts[pts.length - 1], pts[0]) : s;
}
/** Area inside the points (shoelace), in square points. */
export function polygonArea(pts: Pt[]): number {
  let s = 0;
  for (let i = 0; i < pts.length; i++) { const [x1, y1] = pts[i], [x2, y2] = pts[(i + 1) % pts.length]; s += x1 * y2 - x2 * y1; }
  return Math.abs(s) / 2;
}
/** "1:100", "1/50", "100" → 100 (one unit on paper is that many in the world); "2:1" → 0.5. Undefined when it is not a scale. */
export function parseScale(s: string): number | undefined {
  const m = /^\s*(\d+(?:[.,]\d+)?)\s*(?:[:/]\s*(\d+(?:[.,]\d+)?))?\s*$/.exec(s);
  if (!m) return undefined;
  const a = parseFloat(m[1].replace(',', '.')), b = m[2] !== undefined ? parseFloat(m[2].replace(',', '.')) : undefined;
  const k = b === undefined ? a : b / a;
  return Number.isFinite(k) && k > 0 ? k : undefined;
}
export const scaleText = (k: number) => (k >= 1 ? `1:${+k.toFixed(3)}` : `${+(1 / k).toFixed(3)}:1`);

const fmt = (v: number, digits: number, locale?: string) => new Intl.NumberFormat(locale || undefined, { minimumFractionDigits: digits, maximumFractionDigits: digits }).format(v);
/** A real-world length: millimetres become metres from 1 m on, so that plans read as people say them. */
export function realLength(pt: number, unit: Unit, scale = 1, locale?: string): string {
  const v = pt * UNITS[unit].perPoint * scale;
  if (unit === 'mm' && v >= 1000) return `${fmt(v / 1000, 2, locale)} m`;
  return `${fmt(v, UNITS[unit].digits, locale)} ${UNITS[unit].label}`;
}
export function realArea(pt2: number, unit: Unit, scale = 1, locale?: string): string {
  const k = UNITS[unit].perPoint * scale, v = pt2 * k * k;
  if (unit === 'mm' && v >= 1e6) return `${fmt(v / 1e6, 2, locale)} m²`;
  if (unit === 'mm' && v >= 100) return `${fmt(v / 100, 1, locale)} cm²`;
  return `${fmt(v, unit === 'in' ? 2 : unit === 'mm' ? 1 : 0, locale)} ${UNITS[unit].label}²`;
}
/** The angle of a line against the horizontal, 0-180 degrees (the page's y grows downward). */
export const lineAngle = (a: Pt, b: Pt) => { const d = (Math.atan2(a[1] - b[1], b[0] - a[0]) * 180) / Math.PI; return ((d % 180) + 180) % 180; };
