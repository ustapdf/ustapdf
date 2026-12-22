// Run the Android Gradle wrapper with ANDROID_HOME found in the usual places.
import { spawnSync } from 'node:child_process';
import { existsSync } from 'node:fs';
import path from 'node:path';
import os from 'node:os';

const dir = path.resolve(import.meta.dirname, '../android');
const env = { ...process.env };
if (!env.ANDROID_HOME && !env.ANDROID_SDK_ROOT) {
  const guess = [
    env.LOCALAPPDATA && path.join(env.LOCALAPPDATA, 'Android', 'Sdk'),
    path.join(os.homedir(), 'Library', 'Android', 'sdk'),
    path.join(os.homedir(), 'Android', 'Sdk'),
  ].find((p) => p && existsSync(p));
  if (!guess) { console.error('Android SDK not found: set ANDROID_HOME'); process.exit(1); }
  env.ANDROID_HOME = guess;
}
const win = process.platform === 'win32';
const r = spawnSync(win ? `"${path.join(dir, 'gradlew.bat')}"` : './gradlew', process.argv.slice(2), { cwd: dir, env, stdio: 'inherit', shell: win });
process.exit(r.status ?? 1);
