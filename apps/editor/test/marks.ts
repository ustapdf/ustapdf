// Marks put in the boxes of a printed form: which box a click means, and marks that stay inside it.
import { boxNear, markShapes } from '../src/page-hit';

let failed = 0;
const check = (ok: unknown, what: string) => { console.log(`${ok ? 'PASS' : 'FAIL'} ${what}`); if (!ok) failed++; };
const rows = Array.from({ length: 6 }, (_, i) => ({ x: 89, y: 100 + i * 13.92, width: 8.8, height: 8.8 }));

check(boxNear(rows, 93, 118) === rows[1], 'a click in a box means that box');
check(boxNear(rows, 85, 119) === rows[1], 'a click just beside a box means that box');
check(boxNear(rows, 93, 110.5) === rows[0] && boxNear(rows, 93, 112.5) === rows[1], 'between two boxes the nearer one is meant');
check(boxNear(rows, 70, 118) === undefined && boxNear([], 1, 1) === undefined, 'a click further away means no box');
for (const kind of ['check', 'cross', 'dot'] as const) {
  const b = rows[0], s = b.width * 0.8;
  const pts = markShapes(kind, b.x + b.width / 2, b.y + b.height / 2, s, '#111').flatMap((o: any) => (o.points ? o.points : o.x1 !== undefined ? [[o.x1, o.y1], [o.x2, o.y2]] : [[o.x, o.y], [o.x + o.width, o.y + o.height]])) as [number, number][];
  const xs = pts.map((p) => p[0]), ys = pts.map((p) => p[1]);
  check(Math.min(...xs) >= b.x && Math.max(...xs) <= b.x + b.width && Math.min(...ys) >= b.y && Math.max(...ys) <= b.y + b.height
    && Math.abs((Math.min(...xs) + Math.max(...xs)) / 2 - b.x - b.width / 2) < 0.1 && Math.abs((Math.min(...ys) + Math.max(...ys)) / 2 - b.y - b.height / 2) < 0.1, `the ${kind} mark is centred and stays in the box`);
}
process.exit(failed ? 1 : 0);
