/* The unit lengths are shown in (status bar, rulers): millimetres, inches or points. Kept apart from the window so that it can be tested. */
export type Unit = 'mm' | 'in' | 'pt';
export const UNITS: Record<Unit, { /** units per point */ perPoint: number; label: string; digits: number; /** ruler steps between numbers, smallest first */ steps: number[] }> = {
  mm: { perPoint: 25.4 / 72, label: 'mm', digits: 1, steps: [1, 2, 5, 10, 20, 50, 100, 200, 500, 1000] },
  in: { perPoint: 1 / 72, label: 'in', digits: 2, steps: [0.125, 0.25, 0.5, 1, 2, 5, 10, 20, 50] },
  pt: { perPoint: 1, label: 'pt', digits: 0, steps: [5, 10, 20, 50, 100, 200, 500, 1000, 2000] },
};
export const unitOf = (v: unknown): Unit => (v === 'in' || v === 'pt' ? v : 'mm');

/** A length in points as a number of the unit, in the language's number format. */
export function lengthText(pt: number, unit: Unit, locale?: string): string {
  const u = UNITS[unit];
  return new Intl.NumberFormat(locale || undefined, { minimumFractionDigits: u.digits, maximumFractionDigits: u.digits }).format(pt * u.perPoint);
}

/** The ruler for a zoom: the distance between numbers (in the unit) and how many parts each is divided in. `px`: screen pixels per unit. */
export function rulerSteps(unit: Unit, px: number): { major: number; parts: number } {
  const u = UNITS[unit], major = u.steps.find((s) => s * px >= 45) ?? u.steps[u.steps.length - 1];
  // inches are halved down to eighths; the others are divided in tenths
  const parts = unit === 'in' ? ((major * px) / 8 >= 5 ? 8 : (major * px) / 4 >= 5 ? 4 : 2) : (major * px) / 10 >= 4 ? 10 : (major * px) / 5 >= 4 ? 5 : 2;
  return { major, parts };
}
