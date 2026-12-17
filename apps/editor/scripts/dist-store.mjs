// Build the Microsoft Store package (MSIX/AppX) with electron-builder.
// The Store signs the package after certification, so it is built unsigned here.
// Identity values come from Partner Center → the app → Product management → Product identity:
//   USTAPDF_STORE_IDENTITY   Package/Identity/Name          e.g. 12345UstaPDF.UstaPDF
//   USTAPDF_STORE_PUBLISHER  Package/Identity/Publisher     e.g. CN=00000000-0000-0000-0000-000000000000
//   USTAPDF_STORE_PUBLISHER_NAME  Package/Properties/PublisherDisplayName
// Without them a local test package is built with placeholder identity (not accepted by the Store).
import { execFileSync } from 'node:child_process';
import path from 'node:path';

const env = process.env;
const missing = ['USTAPDF_STORE_IDENTITY', 'USTAPDF_STORE_PUBLISHER', 'USTAPDF_STORE_PUBLISHER_NAME'].filter((k) => !env[k]);
if (missing.length) console.warn(`Store identity not set (${missing.join(', ')}): building a local test package only.`);
const identity = env.USTAPDF_STORE_IDENTITY || 'UstaPDF.Local';
const publisher = env.USTAPDF_STORE_PUBLISHER || 'CN=UstaPDF Local';
const publisherName = env.USTAPDF_STORE_PUBLISHER_NAME || 'UstaPDF';

const bin = path.resolve(import.meta.dirname, '../../../node_modules/electron-builder/cli.js');
execFileSync(process.execPath, [bin, '--win', 'appx', '--x64', '--publish', 'never',
  `-c.appx.identityName=${identity}`, `-c.appx.publisher=${publisher}`, `-c.appx.publisherDisplayName=${publisherName}`,
], { cwd: path.resolve(import.meta.dirname, '..'), stdio: 'inherit' });
