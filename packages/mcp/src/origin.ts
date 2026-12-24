/**
 * Whether a request comes from a local page or from a program, judged by its Origin header.
 *
 * A browser names the page a request comes from; programs (curl, MCP clients, scripts) send no Origin.
 * Local pages are the editor served on this machine (localhost, 127.0.0.1, ::1), the desktop app (file://)
 * and app:// pages. Everything else is a website and must not reach the local server. That includes the
 * origin "null", which a browser sends for a sandboxed frame or a data: page: any website can make one.
 */
export function localOrigin(origin: string | undefined): boolean {
  if (!origin) return true;
  if (origin.startsWith('file://') || origin.startsWith('app://')) return true;
  try {
    const h = new URL(origin).hostname;
    return h === 'localhost' || h === '127.0.0.1' || h === '[::1]' || h === '::1';
  } catch {
    return false; // "null" and anything else that is not an address
  }
}
