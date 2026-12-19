// Prepare veraPDF + a Java runtime in apps/editor/vendor/ so the desktop app ships them.
//   node scripts/vendor-verapdf.mjs [--platform win32|darwin|linux] [--arch x64|arm64]
// Same platform as this machine and a JDK with jlink present → a trimmed runtime (~50 MB);
// otherwise the Eclipse Temurin JRE for the target platform is downloaded (checksum verified).
import { existsSync, readdirSync, promises as fsp } from 'node:fs';
import { execFileSync } from 'node:child_process';
import path from 'node:path';
import { pathToFileURL } from 'node:url';

const arg = (n, d) => { const i = process.argv.indexOf(n); return i >= 0 ? process.argv[i + 1] : d; };
const platform = arg('--platform', process.platform);
const arch = arg('--arch', process.arch);
const vendor = path.resolve(import.meta.dirname, '../vendor');
const mcp = await import(pathToFileURL(path.resolve(import.meta.dirname, '../../../packages/mcp/dist/verapdf.js')).href);
const log = (m) => console.log(m);
const exe = (n) => (process.platform === 'win32' ? `${n}.exe` : n);

// modules veraPDF needs (java.desktop: colour spaces / fonts)
const MODULES = 'java.base,java.xml,java.logging,java.desktop,java.naming,java.sql,java.management,java.scripting,java.xml.crypto,jdk.crypto.ec,jdk.unsupported,jdk.charsets,jdk.zipfs';

function findJlink() {
  const dirs = [process.env.JAVA_HOME, ...(process.env.PATH ?? '').split(path.delimiter).map((d) => path.dirname(d))].filter(Boolean);
  if (process.platform === 'win32') {
    for (const base of ['C:\\Program Files\\Eclipse Adoptium', 'C:\\Program Files\\Java', 'C:\\Program Files\\Microsoft']) {
      try { for (const e of readdirSync(base)) dirs.push(path.join(base, e)); } catch { /* none */ }
    }
  }
  for (const d of dirs) {
    const j = path.join(d, 'bin', exe('jlink'));
    if (existsSync(j)) {
      try {
        const v = execFileSync(j, ['--version']).toString().trim();
        if (Number(v.split('.')[0]) >= 17) return j;
      } catch { /* next */ }
    }
  }
  return undefined;
}

await fsp.mkdir(vendor, { recursive: true });
const jreDir = path.join(vendor, 'jre');
const marker = path.join(vendor, 'TARGET');
const target = `${platform}-${arch}`;
const prev = existsSync(marker) ? (await fsp.readFile(marker, 'utf8')).trim() : '';
if (prev && prev !== target) {
  log(`vendor/ was prepared for ${prev}: rebuilding for ${target}`);
  await fsp.rm(jreDir, { recursive: true, force: true });
}

// 1. Java runtime for the target
if (!existsSync(jreDir)) {
  const jlink = platform === process.platform && arch === process.arch ? findJlink() : undefined;
  if (jlink) {
    log(`jlink: trimmed Java runtime (${jlink})`);
    const link = (level) => execFileSync(jlink, ['--add-modules', MODULES, '--strip-debug', '--no-header-files', '--no-man-pages', '--compress', level, '--output', jreDir], { stdio: 'inherit' });
    try {
      link('zip-9'); // JDK 21+
    } catch {
      // JDK 17 knows only the numbered levels
      await fsp.rm(jreDir, { recursive: true, force: true });
      link('2');
    }
  } else {
    await mcp.installJre(vendor, log, platform, arch);
  }
}

// 2. veraPDF CLI (needs a Java that runs here to install it)
if (!existsSync(path.join(vendor, 'verapdf', 'cli.jar'))) {
  const v = mcp.veraPdfValidator({ autoInstall: true, log });
  let java = platform === process.platform ? (await v.locate())?.java : undefined;
  if (!java) {
    // any java 17+ on this machine, else the bundled one if it runs here
    const local = path.join(jreDir, 'bin', exe('java'));
    java = existsSync(local) && platform === process.platform ? local : (await v.ensure()).java;
  }
  await mcp.installVeraPdf(vendor, java, log);
}

await fsp.writeFile(marker, target + '\n');
const licenses = path.join(vendor, 'LICENSES.txt');
await fsp.writeFile(licenses, `Bundled third-party programs
============================

veraPDF ${mcp.VERAPDF_VERSION} (vendor/verapdf) — https://verapdf.org
  Copyright veraPDF Consortium. Dual-licensed under the Mozilla Public License 2.0
  and the GNU General Public License v3 or later; UstaPDF distributes it under MPL-2.0.
  Source code: https://github.com/veraPDF

Java runtime (vendor/jre) — Eclipse Temurin / OpenJDK
  GNU General Public License v2 with the Classpath Exception. See vendor/jre/legal/.
  Source code: https://github.com/adoptium/jdk21u
`);
log(`vendor ready for ${target}: ${vendor}`);
