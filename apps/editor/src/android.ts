/*
 * Android (Capacitor) host: gives the editor the same `window.ustapdfDesktop` API the Electron
 * preload provides, backed by the UstaPdfNative plugin in apps/mobile/android.
 * Must be imported before ./app, which reads `window.ustapdfDesktop` once at load.
 */
import { Capacitor, registerPlugin } from '@capacitor/core';
import { fromBase64, toBase64 } from '@ustapdf/core';
import type { DesktopApi } from './app';

interface NativeFile { name: string; uri: string; base64: string }
interface UstaPdfNative {
  openDocuments(): Promise<{ files: NativeFile[] }>;
  saveDocument(o: { name: string; uri?: string; base64: string; saveAs: boolean; mime?: string }): Promise<{ uri?: string; name?: string }>;
  readDocument(o: { uri: string }): Promise<{ base64: string }>;
  pkiHttp(o: { url: string; base64?: string; contentType?: string }): Promise<{ base64: string }>;
  share(o: { name: string; base64: string }): Promise<void>;
  addListener(event: 'openFile', fn: (f: NativeFile) => void): Promise<unknown>;
  pendingFiles(): Promise<{ files: NativeFile[] }>;
}

export const isAndroid = Capacitor.getPlatform() === 'android';

if (isAndroid) {
  const native = registerPlugin<UstaPdfNative>('UstaPdfNative');
  const toFile = (f: NativeFile) => ({ name: f.name, path: f.uri, data: fromBase64(f.base64) });
  const api: DesktopApi & { share(name: string, data: Uint8Array): Promise<void>; downloadFile(name: string, data: Uint8Array, mime: string): Promise<void> } = {
    async openFiles() {
      return (await native.openDocuments()).files.map(toFile);
    },
    async saveFile(o) {
      const r = await native.saveDocument({ name: o.name, uri: o.path, base64: toBase64(o.data), saveAs: !!o.saveAs });
      return r.uri ?? null;
    },
    async readFile(p) {
      return fromBase64((await native.readDocument({ uri: p })).base64);
    },
    async pkiHttp(url, body, contentType) {
      return fromBase64((await native.pkiHttp({ url, base64: body ? toBase64(body) : undefined, contentType })).base64);
    },
    onOpenFile(fn) {
      void native.addListener('openFile', (f) => fn(toFile(f)));
      // files the app was launched with ("Open with UstaPDF" / share) arrive before the page listens
      void native.pendingFiles().then((r) => r.files.forEach((f) => fn(toFile(f))));
    },
    share: (name, data) => native.share({ name, base64: toBase64(data) }),
    // what a browser would download (attachments, exports, batch results): a "save as" dialog
    async downloadFile(name, data, mime) {
      await native.saveDocument({ name, base64: toBase64(data), saveAs: true, mime });
    },
  };
  (window as any).ustapdfDesktop = api;
  document.documentElement.classList.add('android');
}
