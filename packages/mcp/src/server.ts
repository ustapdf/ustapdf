import { McpServer, ResourceTemplate } from '@modelcontextprotocol/sdk/server/mcp.js';
import { z } from 'zod';
import { availableTools, BUILD, callTool, document, engineOps, restrictionsOf, toBase64, ToolContext, ToolResult } from '@ustapdf/core';
import type { EditorBridge } from './bridge.js';

export const SERVER_INSTRUCTIONS = `UstaPDF: a complete PDF editor for AI agents.
Workflow: open_pdf (or create_pdf / text_to_pdf) → inspect (get_info, get_text, render_page to SEE a page, search_text) → edit → save_pdf.
- Every edit is recorded: undo / redo / get_history. Nothing touches disk until save_pdf.
- Coordinates: PDF points on the page as displayed, origin TOP-LEFT, y downward (A4 = 595x842). render_page grid=true shows a labelled grid; search_text and get_text_layout return exact rects you can reuse.
- run_pipeline applies many steps atomically (all-or-nothing).
- redact really removes content; whiteout only covers it. Call redact with preview=true first and show the user what will go; verify afterwards with render_page.
- Tools marked IRREVERSIBLE (redact, sanitize, flatten, encrypt_pdf…) can be undone only until save_pdf. save_pdf keeps the replaced file as <name>.bak.pdf. Editing a signed PDF invalidates its signatures: the result then carries a ⚠ warning to pass on.
- Turkish and any Unicode text work everywhere (embedded Noto Sans, Noto Serif for Times-like and Noto Sans Mono for Courier-like text).
- If the UstaPDF editor is connected (editor_status), the user sees your changes live; use show_in_editor to point them at a page.
Recipes (which tools, in which order):
- Fill a form: list_form_fields → fill_form {values:{name: value}} (one call for all fields) → render_page to check → save_pdf. No fields (a flat, printed-style form)? detect_form_fields (dryRun first) makes its empty boxes, check boxes and blanks fillable fields named after their labels; or add_text at positions found with get_text_layout / render_page grid=true.
- Change existing text: search_text (exact spelling) → replace_text (keeps font, size and colour) → render_page. Scanned page: ocr mode=editable first.
- Scanned document: ocr (lang tur+eng) → search_text to verify → save_pdf.
- Text that looks right but copies, searches or extracts as garbage (open_pdf warns; mainframe statements): fix_text_encoding → get_text to check → save_pdf.
- Personal data (KVKK/GDPR): find_sensitive_data → redact preview=true, show the user → redact → search_text to confirm it is gone → save_pdf to a new name.
- Sign: all edits first → sign_pdf (timestamp=true, ltv=true for long-term) → verify_signatures → save_pdf. Never edit after signing.
- Archive: convert_to_pdfa → check_pdfa. Merge / split / reorder: merge_documents, split_document, move_pages / reorder_pages.
- Printed table of contents that does not click: link_toc (dryRun first to see how printed page numbers map to PDF pages).
- Same steps for many files: save_workflow once, then batch_process (folder or paths) or run_workflow per document.
- Several edits that must succeed together: run_pipeline.`;

function toMcp(r: ToolResult) {
  const content: any[] = [{ type: 'text', text: r.text }];
  for (const img of r.images ?? []) content.push({ type: 'image', data: toBase64(img.data), mimeType: img.mimeType });
  const out: any = { content, isError: r.isError || undefined };
  if (r.data && typeof r.data === 'object' && !Array.isArray(r.data)) out.structuredContent = r.data;
  return out;
}

export interface ServerOptions {
  bridge?: EditorBridge;
  /** "all" (default) or a comma list of categories, e.g. "document,inspect,pages" */
  toolset?: string;
  version?: string;
  /** address of the web editor served by this process */
  editorUrl?: string;
  /** open a URL in the user's browser */
  openUrl?: (url: string) => void;
}

export function createMcpServer(ctx: ToolContext, o: ServerOptions = {}): McpServer {
  const server = new McpServer(
    { name: 'ustapdf', title: 'UstaPDF', version: o.version ?? BUILD.version },
    { instructions: SERVER_INSTRUCTIONS, capabilities: { logging: {}, resources: { listChanged: true }, tools: { listChanged: false }, prompts: {} } },
  );

  // the editor shows which AI app is connected (Claude, Codex, Cursor…)
  if (o.bridge) {
    const bridge = o.bridge;
    server.server.oninitialized = () => bridge.setMcpClient(server.server.getClientVersion());
  }

  /* ---------------------------------------------------------------- tools */
  const cats = o.toolset && o.toolset !== 'all' ? new Set(o.toolset.split(',').map((s) => s.trim())) : undefined;
  const may = ctx.allow;
  const list = availableTools({ files: !!ctx.files, engine: !!ctx.engine, ocr: !!ctx.engine?.ocr })
    .filter((t) => (!cats || cats.has(t.category) || t.category === 'document') && (!may || may(t.name)));
  // the tools offered are the tools that run: a pipeline or workflow step outside them is refused too
  if (cats || may) { const names = new Set(list.map((t) => t.name)); ctx = { ...ctx, allow: (t) => names.has(t) }; }
  let outdatedTold = false;
  for (const t of list) {
    server.registerTool(t.name, {
      title: t.title,
      description: t.description,
      inputSchema: t.input.shape,
      annotations: {
        title: t.title,
        readOnlyHint: t.annotations?.readOnly ?? false,
        destructiveHint: t.annotations?.destructive ?? false,
        idempotentHint: t.annotations?.idempotent ?? false,
        openWorldHint: t.annotations?.openWorld ?? false,
      },
    }, async (args: any) => {
      const r = await callTool(t.name, args, ctx);
      // after an edit, show the user where it happened
      if (!r.isError && o.bridge?.connected && !t.annotations?.readOnly && typeof args?.page === 'number') {
        try { o.bridge.focus(ctx.ws.get(args.doc).id, args.page); } catch { /* ignore */ }
      }
      const res = toMcp(r);
      // once: tell the AI that the user's editor is newer than this server
      const note = o.bridge?.outdatedNote;
      if (note && !outdatedTold) { outdatedTold = true; res.content.push({ type: 'text', text: note }); }
      return res;
    });
  }

  /* ---------------------------------------------------------------- live editor tools */
  if (o.bridge) {
    const bridge = o.bridge;
    server.registerTool('editor_status', {
      title: 'Editor status',
      description: 'Is the UstaPDF editor open and connected? Which document and page is the user looking at, and what text have they selected? Use this to understand "this page" / "the selected text".',
      inputSchema: {},
      annotations: { readOnlyHint: true },
    }, async () => {
      const v = bridge.view;
      const doc = v.docId ? ctx.ws.list().find((d) => d.id === v.docId) : undefined;
      const text = bridge.connected
        ? `Editor connected (${bridge.connected} window${bridge.connected > 1 ? 's' : ''}).${doc ? ` Viewing "${doc.name}" [${doc.id}] page ${v.page}/${doc.pageCount}.` : ''}${v.selection?.text ? `\nSelected on p${v.selection.page}: "${v.selection.text}"` : ''}${v.tool ? `\nActive tool: ${v.tool}` : ''}`
        : `No editor connected.${o.editorUrl ? ` The editor is at ${o.editorUrl} (open_editor opens it); it connects to this server automatically.` : ' The user can open the UstaPDF editor; it connects automatically to this server.'}`;
      const note = bridge.outdatedNote;
      return toMcp({ text: note ? `${text}\n${note}` : text, data: { connected: bridge.connected, view: v, build: BUILD, newerEditor: bridge.newerEditor } });
    });
    if (o.editorUrl && o.openUrl) {
      const url = o.editorUrl;
      const openUrl = o.openUrl;
      server.registerTool('open_editor', {
        title: 'Open the editor',
        description: 'Open the UstaPDF editor in the user\'s web browser so they can watch and take part in the edits live. Only when the user wants to see the document.',
        inputSchema: {},
        annotations: { readOnlyHint: true, openWorldHint: true },
      }, async () => {
        if (bridge.connected) return toMcp({ text: `The editor is already open (${bridge.connected} window${bridge.connected > 1 ? 's' : ''}).` });
        openUrl(url);
        return toMcp({ text: `Opened ${url} in the browser. It shows all open documents and live changes.` });
      });
    }
    server.registerTool('show_in_editor', {
      title: 'Show page in editor',
      description: 'Scroll the user\'s editor to a page and optionally flash areas (rects in points, top-left origin), with a short message.',
      inputSchema: { doc: z.string().optional(), page: z.number().int().min(1), rects: z.array(z.object({ x: z.number(), y: z.number(), width: z.number(), height: z.number() })).optional(), message: z.string().optional() },
      annotations: { readOnlyHint: true },
    }, async (a) => {
      const d = ctx.ws.get(a.doc);
      if (!bridge.connected) return toMcp({ text: 'No editor connected.', isError: true });
      ctx.ws.activate(d.id, ctx.origin);
      bridge.focus(d.id, a.page, a.rects, a.message);
      return toMcp({ text: `Showing ${d.name} page ${a.page} in the editor.` });
    });
  }

  /* ---------------------------------------------------------------- resources */
  server.registerResource('documents', 'ustapdf://documents', {
    title: 'Open documents', description: 'Documents open in this UstaPDF session', mimeType: 'application/json',
  }, async (uri) => ({ contents: [{ uri: uri.href, mimeType: 'application/json', text: JSON.stringify(ctx.ws.list().map((d) => ctx.ws.summary(d)), null, 2) }] }));

  const docList = async () => ({
    resources: ctx.ws.list().map((d) => ({ uri: `ustapdf://doc/${d.id}/info`, name: `${d.name} — info`, mimeType: 'application/json' })),
  });
  server.registerResource('doc-info', new ResourceTemplate('ustapdf://doc/{id}/info', { list: docList }), {
    title: 'Document info', description: 'Pages, sizes, metadata, counts', mimeType: 'application/json',
  }, async (uri, { id }) => ({ contents: [{ uri: uri.href, mimeType: 'application/json', text: JSON.stringify(await document.getInfo(ctx.ws.get(String(id)).bytes), null, 2) }] }));

  server.registerResource('doc-text', new ResourceTemplate('ustapdf://doc/{id}/text/{page}', { list: undefined }), {
    title: 'Page text', description: 'Plain text of one page ("all" for every page)', mimeType: 'text/plain',
  }, async (uri, { id, page }) => {
    // through the same door as the tool, so that what the user lets an AI read holds here too
    const r = await callTool('get_text', { doc: String(id), ...(String(page) === 'all' ? {} : { pages: String(page) }) }, ctx);
    if (r.isError) throw new Error(r.text);
    return { contents: [{ uri: uri.href, mimeType: 'text/plain', text: r.text }] };
  });

  server.registerResource('doc-page-image', new ResourceTemplate('ustapdf://doc/{id}/page/{page}.png', { list: undefined }), {
    title: 'Page image', description: 'Rendered page (PNG, 100 dpi)', mimeType: 'image/png',
  }, async (uri, { id, page }) => {
    const r = await callTool('render_page', { doc: String(id), page: Number(page), dpi: 100 }, ctx);
    if (r.isError || !r.images?.length) throw new Error(r.isError ? r.text : 'page images are turned off');
    return { contents: [{ uri: uri.href, mimeType: 'image/png', blob: toBase64(r.images[0].data) }] };
  });

  server.registerResource('doc-pdf', new ResourceTemplate('ustapdf://doc/{id}/file.pdf', { list: undefined }), {
    title: 'PDF bytes', description: 'The current state of the document as a PDF file', mimeType: 'application/pdf',
  }, async (uri, { id }) => {
    const d = ctx.ws.get(String(id));
    // the whole file is every page and every picture: not while the user limits what an AI may read, or the tool set is narrowed
    if (ctx.readScope || ctx.allow) throw new Error('the whole file is not handed out while reading is limited');
    if (restrictionsOf(d.bytes)?.copying === false) throw new Error(`"${d.name}" is restricted: its author does not allow copying its content`);
    return { contents: [{ uri: uri.href, mimeType: 'application/pdf', blob: toBase64(d.bytes) }] };
  });

  const stop = ctx.ws.on((e) => {
    if (e.type === 'opened' || e.type === 'closed') {
      try { server.sendResourceListChanged(); } catch { /* not connected yet */ }
    }
  });
  // a session that ends stops listening (HTTP sessions come and go)
  server.server.onclose = () => { if (typeof stop === 'function') stop(); };

  /* ---------------------------------------------------------------- prompts */
  const p = (name: string, title: string, description: string, args: Record<string, z.ZodType<string> | z.ZodOptional<z.ZodType<string>>>, text: (a: any) => string) =>
    server.registerPrompt(name, { title, description, argsSchema: args as any }, (a: any) => ({ messages: [{ role: 'user' as const, content: { type: 'text' as const, text: text(a) } }] }));
  const file = z.string().describe('PDF path or open document name');

  p('summarize', 'Summarize a PDF', 'Read a document and write a structured summary', { file, language: z.string().optional() }, (a) =>
    `Open "${a.file}" with UstaPDF (open_pdf, or use it if already open). Read it with get_text (in chunks if long) and look at pages with figures/tables using render_page. Then write a structured summary in ${a.language ?? 'the document\'s language'}: purpose, key points, numbers/dates/obligations, open questions. Cite page numbers.`);
  p('fill_form', 'Fill a PDF form', 'Interactively fill a form', { file, data: z.string().optional().describe('Facts to use, free text') }, (a) =>
    `Open "${a.file}". Call list_form_fields and render the form pages to understand each field. ${a.data ? `Fill using this information: ${a.data}. ` : ''}Ask me for anything missing, then fill_form, render the pages to verify, and save_pdf to a new file next to the original with "-filled" in the name. If the PDF has no fields, place the answers with add_text at the right positions (use render_page grid=true).`);
  p('redact_personal_data', 'Redact personal data (KVKK/GDPR)', 'Find and permanently remove personal data', { file }, (a) =>
    `Open "${a.file}". Run find_sensitive_data (all kinds) and search for names/addresses you can identify from get_text. Show me the list grouped by page and wait for my confirmation. Then use redact (sensitive kinds + queries), verify with search_text and render_page that nothing remains, run sanitize, and save_pdf as a new "-redacted" file.`);
  p('prepare_for_sharing', 'Prepare for sharing', 'Clean, number, protect and save', { file, password: z.string().optional() }, (a) =>
    `Open "${a.file}". Check get_info and list_annotations. Remove comments if any (ask me), sanitize hidden data, optimize size, add page numbers "{page} / {total}" if missing, set sensible metadata, ${a.password ? `and save with userPassword "${a.password}"` : 'and save'} as a new "-final" file. Report the size before/after.`);
  p('make_searchable', 'OCR a scanned PDF', 'Make a scanned document searchable', { file, language: z.string().optional() }, (a) =>
    `Open "${a.file}" and run ocr with lang "${a.language ?? 'tur+eng'}". Verify with search_text for a few words you can see in render_page, then save_pdf as a "-ocr" file.`);
  p('review_contract', 'Review a contract', 'Highlight risks and add comments', { file }, (a) =>
    `Open "${a.file}" and read it fully with get_text. Identify obligations, deadlines, payment terms, penalties, termination, liability and unusual clauses. For each, highlight_text the exact phrase (yellow = info, red via color for risk) with a short note explaining it, then give me a summary table with page numbers. Do not save until I approve.`);
  p('edit_scanned', 'Edit a scanned document', 'OCR a scan into editable text, then change it', { file, changes: z.string().describe('What to change, free text') }, (a) =>
    `Open "${a.file}". Look at the first page with render_page. Run ocr with mode "editable" and lang "tur+eng". Then make these changes with search_text + replace_text, one at a time, checking each with render_page: ${a.changes}. Tell me about any word OCR misread. Save to a new file name (keep the original).`);
  p('sign_document', 'Sign a document', 'Final checks, digital signature with time-stamp and validation data', { file, certificate: z.string().describe('.p12 / .pfx path') }, (a) =>
    `Open "${a.file}". Make sure every edit is done first (a signature breaks on any later edit). Ask me for the certificate password, the reason and whether the signature should be visible (then where). Call sign_pdf with certificatePath "${a.certificate}", timestamp=true and ltv=true, run verify_signatures, and save_pdf to a new file name.`);
  p('build_bookmarks', 'Create bookmarks from headings', 'Generate a table of contents', { file }, (a) =>
    `Open "${a.file}", detect headings with get_text_layout (larger font sizes) across pages, build a nested outline and apply it with set_outline. Show me the tree, then save.`);

  return server;
}
