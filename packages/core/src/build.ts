/**
 * Which build this is. The editor and the MCP server each carry the BUILD of the core they were built
 * with and compare them over the bridge, so that after an update the user hears that Claude still runs
 * the old server (the MCP client starts it and keeps it until it restarts).
 * scripts/stamp-build.mjs fills in the compiled dist/build.js; running the sources directly gives "dev".
 */
export interface BuildInfo {
  /** package version, e.g. "0.2.0" */
  version: string;
  /** short hash of the newest commit that changed packages/core or packages/mcp; "dev" when not stamped */
  commit: string;
  /** ISO author time of that commit ("" when unknown) */
  time: string;
}

export const BUILD: BuildInfo = { version: '0.0.0', commit: 'dev', time: '' };

/** A build in a few words: "0.2.0 (a1b2c3d, 2026-12-20 01:15)". */
export function describeBuild(b: BuildInfo): string {
  return b.commit === 'dev' ? 'dev' : `${b.version} (${b.commit}${b.time ? `, ${b.time.slice(0, 16).replace('T', ' ')}` : ''})`;
}

function semver(a: string, b: string): number {
  const p = (v: string) => v.split(/[.+-]/).slice(0, 3).map((x) => parseInt(x, 10) || 0);
  const [x, y] = [p(a), p(b)];
  for (let i = 0; i < 3; i++) if (x[i] !== y[i]) return x[i] < y[i] ? -1 : 1;
  return 0;
}

/**
 * -1 when a is older than b, 1 when newer, 0 when they are the same build or cannot be told apart.
 * A missing b (a peer from before builds were compared) counts as older; "dev" builds are never compared.
 */
export function compareBuilds(a: BuildInfo, b: BuildInfo | undefined | null): number {
  if (a.commit === 'dev') return 0;
  if (!b?.commit) return 1;
  if (b.commit === 'dev') return 0;
  const v = semver(a.version, b.version);
  if (v) return v;
  // the same shared code, or no way to tell which is newer (e.g. a Docker build without git)
  if (a.commit === b.commit || !a.time || !b.time) return 0;
  return a.time < b.time ? -1 : a.time > b.time ? 1 : 0;
}

/** The MCP client that started the server, as it introduced itself (MCP initialize → clientInfo). */
export interface McpClientInfo {
  name: string;
  version?: string;
  title?: string;
}

/** A short, familiar name for an MCP client ("Claude", "Codex", "Cursor"…); undefined when unknown. */
export function clientDisplayName(c: McpClientInfo | undefined | null): string | undefined {
  if (!c?.name) return undefined;
  const n = `${c.name} ${c.title ?? ''}`.toLowerCase();
  if (n.includes('claude-code') || n.includes('claude code')) return 'Claude Code';
  if (n.includes('claude')) return 'Claude';
  if (n.includes('codex')) return 'Codex';
  if (n.includes('chatgpt') || n.includes('openai')) return 'ChatGPT';
  if (n.includes('cursor')) return 'Cursor';
  if (n.includes('visual studio code') || n.includes('vscode')) return 'VS Code';
  if (n.includes('gemini')) return 'Gemini CLI';
  if (n.includes('windsurf')) return 'Windsurf';
  return c.title || c.name;
}

/** Claude Desktop, which can update UstaPDF by installing a new .mcpb extension. */
export function isClaudeDesktop(c: McpClientInfo | undefined | null): boolean {
  // Claude Desktop introduces itself as "claude-ai"
  return c?.name?.toLowerCase() === 'claude-ai' || /claude desktop/i.test(c?.title ?? '');
}
