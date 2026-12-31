/*
 * PKCS#11 signing (#9): smart cards and USB tokens through the library their maker ships (the "PKCS#11
 * module", a .so / .dylib / .dll), on every system. On Windows the certificate store (certstore.ts) needs
 * no setup and is used unless a module is named; on Linux and macOS this is the way to a card.
 *
 * No native module: the work is done by OpenSC's pkcs11-tool, which the user installs. UstaPDF hands it
 * the digest (for an RSA key wrapped as PKCS#1 DigestInfo) and gets the signature back; the private key never
 * leaves the card. The PIN goes to pkcs11-tool through its environment, never on a command line.
 * A wrong PIN is never tried twice: cards lock after a few wrong tries.
 */
import { execFile } from 'node:child_process';
import { X509Certificate } from 'node:crypto';
import fs from 'node:fs/promises';
import path from 'node:path';
import type { CertStore, StoreCertificate } from '@ustapdf/core';
import { inTempFolder } from './leftovers.js';

export interface Pkcs11Options {
  /** the card's PKCS#11 library, e.g. /usr/lib/libakisp11.so or opensc-pkcs11.so */
  module: string;
  /** pkcs11-tool (default: the one on the PATH, or OpenSC's usual place on Windows) */
  tool?: string;
  /** index of the slot when several cards are plugged in (pkcs11-tool --list-slots) */
  slot?: string;
  /** the PIN; default: read from USTAPDF_PKCS11_PIN each time a signature is made */
  pin?: () => string | undefined;
}

/** DER header of DigestInfo for SHA-256: what RSA PKCS#1 v1.5 signs is this followed by the digest. */
const DIGEST_INFO_SHA256 = Buffer.from('3031300d060960864801650304020105000420', 'hex');
const PIN_VAR = 'USTAPDF_P11_PIN_FOR_TOOL';

function defaultTool(): string {
  return process.platform === 'win32' ? path.join(process.env.ProgramFiles ?? 'C:\\Program Files', 'OpenSC Project', 'OpenSC', 'tools', 'pkcs11-tool.exe') : 'pkcs11-tool';
}

/** What pkcs11-tool said, in words a user can act on. */
function explain(tool: string, err: { code?: unknown; message: string }, stderr: string): Error {
  if (err.code === 'ENOENT') return new Error(`pkcs11-tool was not found (${tool}): install OpenSC, or set USTAPDF_PKCS11_TOOL to its path`);
  const s = `${stderr}\n${err.message}`;
  if (/CKR_PIN_INCORRECT/.test(s)) return new Error('the card refused the PIN (CKR_PIN_INCORRECT). It was not tried again: cards lock after a few wrong PINs');
  if (/CKR_PIN_LOCKED/.test(s)) return new Error('the card\'s PIN is locked (CKR_PIN_LOCKED): unlock it with the PUK in the card maker\'s program');
  if (/CKR_TOKEN_NOT_PRESENT|No slot with a token|no slots/i.test(s)) return new Error('no card or token was found: plug it in, or check USTAPDF_PKCS11_SLOT');
  if (/Failed to load pkcs11 module|cannot open shared object|C_LoadModule/i.test(s)) return new Error('the PKCS#11 module could not be loaded: check the path in USTAPDF_PKCS11_MODULE');
  const line = stderr.split('\n').map((l) => l.trim()).filter((l) => l && !/^Using slot/.test(l)).pop();
  return new Error(line ? `pkcs11-tool: ${line}` : err.message);
}

function run(tool: string, args: string[], env: Record<string, string>, timeout: number): Promise<string> {
  return new Promise((resolve, reject) => {
    execFile(tool, args, { env: { ...process.env, ...env }, timeout, windowsHide: true, maxBuffer: 16 * 1024 * 1024, encoding: 'utf8' },
      (err, stdout, stderr) => (err ? reject(explain(tool, err, String(stderr))) : resolve(stdout)));
  });
}

const inTemp = <T>(fn: (dir: string) => Promise<T>) => inTempFolder('p11', fn);

export function pkcs11CertStore(o: Pkcs11Options): CertStore {
  const tool = o.tool || defaultTool();
  const base = ['--module', o.module, ...(o.slot ? ['--slot-index', o.slot] : [])];
  const cn = (subject: string) => /^CN=(.+)$/m.exec(subject)?.[1] ?? subject.replace(/\n/g, ', ');

  /** Every certificate on the card that has an id (reading them needs no PIN). */
  const read = () => inTemp(async (dir) => {
    const listing = await run(tool, [...base, '--list-objects', '--type', 'cert'], {}, 60_000);
    const ids = [...new Set([...listing.matchAll(/^\s*ID:\s*([0-9a-fA-F]+)\s*$/gm)].map((m) => m[1].toLowerCase()))];
    const out: { id: string; der: Buffer; x: X509Certificate }[] = [];
    for (const id of ids) {
      const f = path.join(dir, `${id}.der`);
      await run(tool, [...base, '--read-object', '--type', 'cert', '--id', id, '--output-file', f], {}, 60_000);
      const der = await fs.readFile(f);
      try { out.push({ id, der, x: new X509Certificate(der) }); } catch { /* not an X.509 certificate */ }
    }
    return out;
  });

  return {
    name: `PKCS#11 (${path.basename(o.module)})`,
    async list(): Promise<StoreCertificate[]> {
      // the certificates of people; those of the authorities that issued them are on the card too
      return (await read()).filter((c) => !c.x.ca).map((c) => ({ id: c.id, subject: cn(c.x.subject), issuer: cn(c.x.issuer), notAfter: new Date(c.x.validTo).toISOString(), provider: path.basename(o.module), smartCard: true, certificate: new Uint8Array(c.der) }));
    },
    async chain(id) {
      const all = await read();
      let at = all.find((c) => c.id === id.toLowerCase());
      const chain: Uint8Array[] = [];
      for (let n = 0; at && n < 8; n++) {
        const cur: { id: string; der: Buffer; x: X509Certificate } = at;
        const up = all.find((c) => c !== cur && cur.x.checkIssued(c.x));
        if (!up || chain.some((d) => Buffer.from(d).equals(up.der))) break;
        chain.push(new Uint8Array(up.der));
        at = up;
      }
      return chain;
    },
    async signHash(id, digest) {
      const pin = o.pin ? o.pin() : process.env.USTAPDF_PKCS11_PIN;
      if (!pin) throw new Error('the card needs its PIN: set USTAPDF_PKCS11_PIN in the environment of the UstaPDF server (it reaches pkcs11-tool through the environment, not on a command line)');
      const cert = (await read()).find((c) => c.id === id.toLowerCase());
      const ec = cert?.x.publicKey.asymmetricKeyType === 'ec';
      if (![32, ...(ec ? [48, 64] : [])].includes(digest.length)) throw new Error('the digest has the wrong length for this key');
      return inTemp(async (dir) => {
        const input = path.join(dir, 'digest.bin'), output = path.join(dir, 'signature.bin');
        await fs.writeFile(input, ec ? digest : Buffer.concat([DIGEST_INFO_SHA256, Buffer.from(digest)]), { mode: 0o600 });
        await run(tool, [...base, '--login', '--pin', `env:${PIN_VAR}`, '--sign', '--mechanism', ec ? 'ECDSA' : 'RSA-PKCS', '--id', id, '--input-file', input, '--output-file', output], { [PIN_VAR]: pin }, 120_000);
        return new Uint8Array(await fs.readFile(output));
      });
    },
  };
}
