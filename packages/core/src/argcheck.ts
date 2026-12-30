import type { z } from 'zod';

/** An argument a schema does not know, and the known ones at its place. */
export interface UnknownArg { path: string; key: string; known: string[] }

/**
 * The arguments a call gives that its tool does not have. Zod drops them without a word, and the tool then
 * runs without what the caller asked for: a redaction called with a misspelled argument leaves the text
 * in the file and reports success.
 */
export function unknownArgs(schema: z.ZodType, value: unknown, path = ''): UnknownArg[] {
  const def = (schema as any)?._zod?.def;
  if (!def || value === undefined || value === null) return [];
  switch (def.type) {
    case 'optional': case 'nullable': case 'default': case 'prefault': case 'nonoptional': case 'readonly': case 'catch':
      return unknownArgs(def.innerType, value, path);
    case 'pipe': return unknownArgs(def.in, value, path);
    case 'lazy': return unknownArgs(def.getter(), value, path);
    case 'array': return Array.isArray(value) ? value.flatMap((v, i) => unknownArgs(def.element, v, `${path}[${i}]`)) : [];
    case 'record': return typeof value === 'object' ? Object.entries(value).flatMap(([k, v]) => unknownArgs(def.valueType, v, path ? `${path}.${k}` : k)) : [];
    case 'union': {
      // the member the value fits; of several, the one that leaves the least over
      const fits = (def.options as z.ZodType[]).filter((o) => o.safeParse(value).success).map((o) => unknownArgs(o, value, path));
      return fits.sort((a, b) => a.length - b.length)[0] ?? [];
    }
    case 'object': {
      if (typeof value !== 'object' || Array.isArray(value)) return [];
      const shape = def.shape as Record<string, z.ZodType>, known = Object.keys(shape);
      const open = def.catchall && def.catchall._zod?.def?.type !== 'never';
      return Object.entries(value).flatMap(([k, v]) => {
        if (Object.hasOwn(shape, k)) return unknownArgs(shape[k], v, path ? `${path}.${k}` : k);
        return v === undefined || open ? [] : [{ path, key: k, known }];
      });
    }
    default: return [];
  }
}

/** How many letters have to change to make one word of the other. */
export function editDistance(a: string, b: string): number {
  const d = Array.from({ length: b.length + 1 }, (_, i) => i);
  for (let i = 1; i <= a.length; i++) {
    let prev = d[0]; d[0] = i;
    for (let j = 1; j <= b.length; j++) { const tmp = d[j]; d[j] = Math.min(d[j] + 1, d[j - 1] + 1, prev + (a[i - 1] === b[j - 1] ? 0 : 1)); prev = tmp; }
  }
  return d[b.length];
}

/** Other words an AI or a person uses for the same argument. */
const SAME: string[][] = [
  ['query', 'queries', 'text', 'find', 'search', 'pattern', 'term', 'terms', 'words', 'keyword'], ['path', 'file', 'filename', 'filePath', 'output', 'outputPath', 'out', 'savePath'],
  ['page', 'pages', 'pageNumber', 'pageNumbers', 'pageRange', 'range'], ['doc', 'document', 'documentId', 'docId', 'id'], ['rect', 'rects', 'areas', 'regions', 'region', 'box', 'bbox'],
  ['sensitive', 'kinds', 'types', 'categories'], ['preview', 'dryRun'], ['replace', 'replacement', 'with'], ['folder', 'dir', 'directory', 'outputDir'], ['color', 'colour'],
];

/** The known argument that was most likely meant. */
function meant(key: string, known: string[]): string | undefined {
  const low = key.toLowerCase().replace(/[_-]/g, '');
  const near = known.map((k) => ({ k, d: editDistance(low, k.toLowerCase()) })).sort((a, b) => a.d - b.d)[0];
  if (near && near.d <= Math.min(2, Math.floor(low.length / 3))) return near.k;
  const group = SAME.find((g) => g.some((w) => w.toLowerCase() === low));
  return group?.find((w) => known.includes(w));
}

/** The unknown arguments in words: what was not understood, and what to write instead. */
export function describeUnknown(tool: string, list: UnknownArg[]): { message: string; next: string } {
  const name = (u: UnknownArg) => (u.path ? `${u.path}.${u.key}` : u.key);
  const hints = list.map((u) => { const m = meant(u.key, u.known); return m && `"${u.key}" → "${m}"`; }).filter(Boolean);
  const known = [...new Set(list.map((u) => `${u.path ? `${u.path}: ` : ''}${u.known.join(', ') || 'no arguments'}`))];
  return {
    message: `${tool} has no argument ${list.map((u) => `"${name(u)}"`).join(', ')}: nothing was done`,
    next: `${hints.length ? `did you mean ${hints.join(', ')}? ` : ''}Known: ${known.join(' · ')}`,
  };
}
