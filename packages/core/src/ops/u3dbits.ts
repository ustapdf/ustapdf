/**
 * U3D (ECMA-363) bit encoding: the arithmetic coder every U3D block is written with.
 * A faithful port of the normative algorithm (clause 10) and its example implementation (Annex A),
 * so the bytes match what Acrobat and the Intel U3D library expect.
 */

const CONTEXT8 = 0;
export const STATIC_FULL = 0x400;
const MAX_RANGE = STATIC_FULL + 0x3fff;
const HALF = 0x8000;
const NOT_HALF = 0x7fff;
const QUARTER = 0x4000;
const NOT_THREE_QUARTER = 0x3fff;
const ELEPHANT = 0x1fff;
const MAX_SYMBOL = 0xffff;
const SWAP8 = [0, 8, 4, 12, 2, 10, 6, 14, 1, 9, 5, 13, 3, 11, 7, 15];
const swap8 = (v: number) => (SWAP8[v & 0xf] << 4) | SWAP8[v >> 4];

/** context for a value in 0..range-1 (static, uniform); ranges ≥ 0x3FFF are written uncompressed */
export const rangeContext = (range: number) => STATIC_FULL + range;

class ContextManager {
  private sym = new Map<number, Uint16Array>();
  private cum = new Map<number, Uint16Array>();

  private dynamic(ctx: number) {
    return ctx < STATIC_FULL && ctx !== CONTEXT8;
  }

  add(ctx: number, symbol: number) {
    if (!this.dynamic(ctx) || symbol >= MAX_SYMBOL) return;
    let cum = this.cum.get(ctx);
    let sym = this.sym.get(ctx)!;
    if (!cum || cum.length <= symbol) {
      const nc = new Uint16Array(symbol + 32);
      const ns = new Uint16Array(symbol + 32);
      if (!cum) { nc[0] = 1; ns[0] = 1; } else { nc.set(cum); ns.set(sym); }
      cum = nc; sym = ns;
      this.cum.set(ctx, cum); this.sym.set(ctx, sym);
    }
    if (cum[0] >= ELEPHANT) {
      let acc = 0;
      for (let i = cum.length - 1; i >= 0; i--) {
        sym[i] >>= 1;
        acc = (acc + sym[i]) & 0xffff;
        cum[i] = acc;
      }
      sym[0]++;
      cum[0]++;
    }
    sym[symbol]++;
    for (let i = 0; i <= symbol; i++) cum[i]++;
  }

  freq(ctx: number, symbol: number): number {
    if (!this.dynamic(ctx)) return 1;
    const s = this.sym.get(ctx);
    if (s && symbol < s.length) return s[symbol];
    return symbol === 0 ? 1 : 0;
  }

  cumFreq(ctx: number, symbol: number): number {
    if (!this.dynamic(ctx)) return symbol - 1;
    const c = this.cum.get(ctx);
    if (!c) return 0;
    return symbol < c.length ? c[0] - c[symbol] : c[0];
  }

  total(ctx: number): number {
    if (this.dynamic(ctx)) return this.cum.get(ctx)?.[0] ?? 1;
    return ctx === CONTEXT8 ? 256 : ctx - STATIC_FULL;
  }

  symbolFromFreq(ctx: number, f: number): number {
    if (!this.dynamic(ctx)) return f + 1;
    const c = this.cum.get(ctx);
    let r = 0;
    if (c && f !== 0 && c[0] >= f) {
      for (let i = 0; i < c.length; i++) {
        if (this.cumFreq(ctx, i) <= f) r = i;
        else break;
      }
    }
    return r;
  }
}

export class BitWriter {
  private cm = new ContextManager();
  private high = 0xffff;
  private low = 0;
  private underflow = 0;
  private compressed = false;
  private bytes: number[] = [];
  private cur = 0;
  private bit = 0; // bit offset within the current byte

  private writeBit(b: number) {
    if (b & 1) this.cur |= 1 << this.bit;
    if (++this.bit === 8) { this.bytes.push(this.cur); this.cur = 0; this.bit = 0; }
  }

  private writeSymbol(ctx: number, value: number): boolean {
    let symbol = value + 1;
    const total = this.cm.total(ctx);
    let cum = this.cm.cumFreq(ctx, symbol);
    let freq = this.cm.freq(ctx, symbol);
    if (freq === 0) {
      symbol = 0;
      cum = this.cm.cumFreq(ctx, 0);
      freq = this.cm.freq(ctx, 0);
    }
    const escape = symbol === 0;
    const range = this.high + 1 - this.low;
    this.high = this.low - 1 + Math.floor((range * (cum + freq)) / total);
    this.low = this.low + Math.floor((range * cum) / total);
    this.cm.add(ctx, symbol);
    let bit = this.low >> 15;
    while ((this.high & HALF) === (this.low & HALF)) {
      this.high &= ~HALF;
      this.high += this.high + 1;
      this.writeBit(bit);
      while (this.underflow > 0) { this.underflow--; this.writeBit(~bit & 1); }
      this.low &= ~HALF;
      this.low += this.low;
      bit = this.low >> 15;
    }
    while ((this.high & QUARTER) === 0 && (this.low & QUARTER) === QUARTER) {
      this.high &= ~HALF;
      this.high <<= 1;
      this.low <<= 1;
      this.high |= HALF | 1;
      this.low &= ~HALF;
      this.underflow++;
    }
    return escape;
  }

  u8(v: number) { this.writeSymbol(CONTEXT8, swap8(v & 0xff)); }
  u16(v: number) { this.u8(v & 0xff); this.u8((v >>> 8) & 0xff); }
  u32(v: number) { v >>>= 0; this.u16(v & 0xffff); this.u16(v >>> 16); }
  i16(v: number) { this.u16(v & 0xffff); }
  i32(v: number) { this.u32(v | 0); }
  u64(v: number) { this.u32(v % 4294967296); this.u32(Math.floor(v / 4294967296)); }
  f32(v: number) { const b = new DataView(new ArrayBuffer(4)); b.setFloat32(0, v, true); this.u32(b.getUint32(0, true)); }
  f64(v: number) { const b = new DataView(new ArrayBuffer(8)); b.setFloat64(0, v, true); this.u32(b.getUint32(0, true)); this.u32(b.getUint32(4, true)); }
  str(s: string) { const b = new TextEncoder().encode(s); this.u16(b.length); for (const x of b) this.u8(x); }
  /** raw bytes (already encoded blocks inside a modifier chain); only valid while nothing is compressed */
  raw(b: Uint8Array) { for (const x of b) this.u8(x); }

  private compressedValue(ctx: number, v: number, write: (v: number) => void) {
    this.compressed = true;
    if (ctx !== 0 && ctx < MAX_RANGE) {
      if (this.writeSymbol(ctx, v)) { write(v); this.cm.add(ctx, v + 1); }
    } else write(v);
  }
  cu32(ctx: number, v: number) { this.compressedValue(ctx, v >>> 0, (x) => this.u32(x)); }
  cu16(ctx: number, v: number) { this.compressedValue(ctx, v & 0xffff, (x) => this.u16(x)); }
  cu8(ctx: number, v: number) { this.compressedValue(ctx, v & 0xff, (x) => this.u8(x)); }

  /** the encoded data section */
  finish(): Uint8Array {
    if (this.compressed) this.u32(0); // flush the arithmetic coder
    if (this.bit) { this.bytes.push(this.cur); this.cur = 0; this.bit = 0; }
    // the reference encoder (Intel U3D library) leaves 32 more zero bits after the flush: match it byte for byte
    if (this.compressed) this.bytes.push(0, 0, 0, 0);
    return Uint8Array.from(this.bytes);
  }
}

const FAST_NOT_MASK = [0xffff, 0x7fff, 0x3fff, 0x1fff, 0x0fff];
const READ_COUNT = [4, 3, 2, 2, 1, 1, 1, 1, 0, 0, 0, 0, 0, 0, 0, 0];

export class BitReader {
  private cm = new ContextManager();
  private high = 0xffff;
  private low = 0;
  private underflow = 0;
  private pos = 0; // bit position

  constructor(private data: Uint8Array) {}

  private bitAt(p: number): number {
    const byte = p >> 3;
    return byte < this.data.length ? (this.data[byte] >> (p & 7)) & 1 : 0;
  }

  private readSymbol(ctx: number): number {
    const start = this.pos;
    let code = this.bitAt(this.pos);
    this.pos += 1 + this.underflow;
    // 15 bits, most significant first in the stream order
    let v = 0;
    for (let i = 0; i < 15; i++) v |= this.bitAt(this.pos + i) << i;
    this.pos += 15;
    v += v;
    v = SWAP8[(v >> 12) & 0xf] | (SWAP8[(v >> 8) & 0xf] << 4) | (SWAP8[(v >> 4) & 0xf] << 8) | (SWAP8[v & 0xf] << 12);
    code = ((code << 15) | v) >>> 0;
    this.pos = start;

    const total = this.cm.total(ctx);
    const range = this.high + 1 - this.low;
    const codeCum = Math.floor((total * (1 + code - this.low) - 1) / range);
    const value = this.cm.symbolFromFreq(ctx, codeCum);
    const vCum = this.cm.cumFreq(ctx, value);
    const vFreq = this.cm.freq(ctx, value);
    let low = this.low;
    let high = low - 1 + Math.floor((range * (vCum + vFreq)) / total);
    low = low + Math.floor((range * vCum) / total);
    this.cm.add(ctx, value);

    let bitCount = READ_COUNT[((low >> 12) ^ (high >> 12)) & 0xf];
    low &= FAST_NOT_MASK[bitCount];
    high &= FAST_NOT_MASK[bitCount];
    high <<= bitCount;
    low <<= bitCount;
    high |= (1 << bitCount) - 1;
    let mLow = HALF & low;
    let mHigh = HALF & high;
    while ((mLow | mHigh) === 0 || (mLow === HALF && mHigh === HALF)) {
      low = (NOT_HALF & low) << 1;
      high = ((NOT_HALF & high) << 1) | 1;
      mLow = HALF & low;
      mHigh = HALF & high;
      bitCount++;
    }
    const savedLow = mLow;
    const savedHigh = mHigh;
    if (bitCount > 0) { bitCount += this.underflow; this.underflow = 0; }
    mLow = QUARTER & low;
    mHigh = QUARTER & high;
    let uf = 0;
    while (mLow === 0x4000 && mHigh === 0) {
      low &= NOT_THREE_QUARTER;
      high &= NOT_THREE_QUARTER;
      low += low;
      high += high;
      high |= 1;
      mLow = QUARTER & low;
      mHigh = QUARTER & high;
      uf++;
    }
    this.underflow += uf;
    this.low = low | savedLow;
    this.high = high | savedHigh;
    this.pos += bitCount;
    return value;
  }

  u8(): number { return swap8((this.readSymbol(CONTEXT8) - 1) & 0xff); }
  u16(): number { const a = this.u8(); return a | (this.u8() << 8); }
  u32(): number { const a = this.u16(); return (a | (this.u16() << 16)) >>> 0; }
  i16(): number { const v = this.u16(); return v & 0x8000 ? v - 0x10000 : v; }
  i32(): number { return this.u32() | 0; }
  u64(): number { const lo = this.u32(); return lo + this.u32() * 4294967296; }
  f32(): number { const b = new DataView(new ArrayBuffer(4)); b.setUint32(0, this.u32(), true); return b.getFloat32(0, true); }
  f64(): number { const b = new DataView(new ArrayBuffer(8)); b.setUint32(0, this.u32(), true); b.setUint32(4, this.u32(), true); return b.getFloat64(0, true); }
  str(): string { const n = this.u16(); const b = new Uint8Array(n); for (let i = 0; i < n; i++) b[i] = this.u8(); return new TextDecoder().decode(b); }

  private compressedValue(ctx: number, read: () => number): number {
    if (ctx !== 0 && ctx < MAX_RANGE) {
      const s = this.readSymbol(ctx);
      if (s !== 0) return s - 1;
      const v = read();
      this.cm.add(ctx, v + 1);
      return v;
    }
    return read();
  }
  cu32(ctx: number): number { return this.compressedValue(ctx, () => this.u32()); }
  cu16(ctx: number): number { return this.compressedValue(ctx, () => this.u16()); }
  cu8(ctx: number): number { return this.compressedValue(ctx, () => this.u8()); }
}
