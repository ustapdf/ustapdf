/*
 * Restricted PDFs: encrypted, but with an empty user password, so every reader opens them without
 * asking; the owner password guards what may be done with them (print, copy, change…).
 *
 * UstaPDF keeps such a document encrypted, exactly as it is on disk: it can be viewed, searched and
 * saved with its protection intact. Operations that change it go through ops/common load(), which
 * refuses it until the owner password unlocks it (decrypt_pdf).
 */
import { PDFDict, PDFDocument, PDFName, PDFNumber } from '@cantoo/pdf-lib';

export interface Restrictions {
  printing: boolean; copying: boolean; modifying: boolean; annotating: boolean; fillingForms: boolean; documentAssembly: boolean;
}

const known = new WeakMap<Uint8Array, Restrictions | null>();
const ENCRYPT = [...'/Encrypt'].map((c) => c.charCodeAt(0));

/** Quick look for an /Encrypt entry (a trailer is never encrypted or compressed). */
export function mentionsEncrypt(b: Uint8Array): boolean {
  for (let i = b.indexOf(ENCRYPT[0]); i >= 0; i = b.indexOf(ENCRYPT[0], i + 1)) {
    let k = 1;
    while (k < ENCRYPT.length && b[i + k] === ENCRYPT[k]) k++;
    if (k === ENCRYPT.length) return true;
  }
  return false;
}

/** What a restricted PDF allows; null when the file is not encrypted or needs a password to open. */
export async function findRestrictions(bytes: Uint8Array): Promise<Restrictions | null> {
  const k = known.get(bytes);
  if (k !== undefined) return k;
  let r: Restrictions | null = null;
  if (mentionsEncrypt(bytes)) {
    try {
      const raw = await PDFDocument.load(bytes, { ignoreEncryption: true, updateMetadata: false, parseSpeed: 5000 });
      const enc = raw.context.lookup(raw.context.trailerInfo.Encrypt);
      if (enc instanceof PDFDict) {
        await PDFDocument.load(bytes, { password: '', updateMetadata: false, parseSpeed: 5000 } as any); // throws when a password is needed
        const num = (n: string) => { const v = enc.lookup(PDFName.of(n)); return v instanceof PDFNumber ? v.asNumber() : 0; };
        const p = num('P') | 0, old = num('R') === 2; // revision 2 has only the first four permissions
        const bit = (n: number) => (p & (1 << (n - 1))) !== 0;
        r = {
          printing: bit(3), modifying: bit(4), copying: bit(5), annotating: bit(6),
          fillingForms: old ? bit(6) : bit(9) || bit(6), documentAssembly: old ? bit(4) : bit(11) || bit(4),
        };
      }
    } catch { /* needs a password, or cannot be read: not our case */ }
  }
  known.set(bytes, r);
  return r;
}

/** The same without waiting, for bytes that were looked at before (every document in a Workspace). */
export const restrictionsOf = (bytes: Uint8Array): Restrictions | undefined => known.get(bytes) ?? undefined;

export const allowsEverything = (r: Restrictions) => Object.values(r).every(Boolean);
