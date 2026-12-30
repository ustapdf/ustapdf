import { McpServer, ResourceTemplate } from '@modelcontextprotocol/sdk/server/mcp.js';
import { CallToolRequestSchema, ListToolsRequestSchema } from '@modelcontextprotocol/sdk/types.js';
import { z } from 'zod';
import { availableTools, BUILD, callTool, CORE_TOOLS, describeUnknown, slimSchema, toolJsonSchema, toolMap, unknownArgs, type ToolDef, document, engineOps, restrictionsOf, toBase64, ToolContext, ToolResult } from '@ustapdf/core';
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
- Personal data (KVKK/GDPR): find_sensitive_data, and get_text for names in running text → redact with names, queries and sensitive in ONE call, preview=true, show the user → the same without preview → act on ⚠ lines (scanned pages need ocr first) → search_text to confirm it is gone → save_pdf to a new name.
- Sign: all edits first → sign_pdf (timestamp=true, ltv=true for long-term) → verify_signatures → save_pdf. Never edit after signing.
- Archive: convert_to_pdfa → check_pdfa. Merge / split / reorder: merge_documents, split_document, move_pages / reorder_pages.
- Printed table of contents that does not click: link_toc (dryRun first to see how printed page numbers map to PDF pages).
- Same steps for many files: save_workflow once, then batch_process (folder or paths) or run_workflow per document.
- Several edits that must succeed together: run_pipeline.`;

function toMcp(r: ToolResult) {
  const content: any[] = [{ type: 'text', text: r.text }];
  for (const img of r.images ?? []) content.push({ type: 'image', data: toBase64(img.data), mimeType: img.mimeType });
  // The text only, no structuredContent: a client that gets both may hand the AI the data and drop the text (Claude Code
  // does). get_text then says how many letters a page has, not which, warnings are lost, and long lists come in full.
  const out: any = { content, isError: r.isError || undefined };
  return out;
}

export interface ServerOptions {
  bridge?: EditorBridge;
  /** "all" (default), "core" (the most used tools; the others through more_tools and run_tool) or a comma list of categories, e.g. "document,inspect,pages" */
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
  const core = o.toolset?.trim() === 'core';
  const cats = o.toolset && o.toolset !== 'all' && !core ? new Set(o.toolset.split(',').map((s) => s.trim())) : undefined;
  const may = ctx.allow;
  const list = availableTools({ files: !!ctx.files, engine: !!ctx.engine, ocr: !!ctx.engine?.ocr })
    .filter((t) => (!cats || cats.has(t.category) || t.category === 'document') && (!may || may(t.name)));
  // the tools offered are the tools that run: a pipeline or workflow step outside them is refused too
  if (cats || may) { const names = new Set(list.map((t) => t.name)); ctx = { ...ctx, allow: (t) => names.has(t) }; }
  let outdatedTold = false;
  /*
   * The tools are listed and called here, not by the SDK's helper. That one drops arguments a tool does not
   * have before UstaPDF sees them (the call then does something else than was asked, and says it went well),
   * and its list carries parts that only cost the AI reading.
   */
  interface Offered { def: Record<string, unknown>; run: (args: any) => Promise<any> }
  const offered = new Map<string, Offered>();
  const offer = (name: string, title: string, description: string, input: Record<string, unknown>, annotations: Record<string, boolean>, run: Offered['run']) =>
    offered.set(name, { def: { name, title, description, inputSchema: input, annotations }, run });
  const hintsOf = (t: ToolDef) => ({
    readOnlyHint: t.annotations?.readOnly ?? false, destructiveHint: t.annotations?.destructive ?? false,
    idempotentHint: t.annotations?.idempotent ?? false, openWorldHint: t.annotations?.openWorld ?? false,
  });
  const runTool = async (name: string, args: any) => {
    const r = await callTool(name, args, ctx);
    // after an edit, show the user where it happened
    if (!r.isError && o.bridge?.connected && !toolMap.get(name)?.annotations?.readOnly && typeof args?.page === 'number') {
      try { o.bridge.focus(ctx.ws.get(args.doc).id, args.page); } catch { /* ignore */ }
    }
    const res = toMcp(r);
    // once: tell the AI that the user's editor is newer than this server
    const note = o.bridge?.outdatedNote;
    if (note && !outdatedTold) { outdatedTold = true; res.content.push({ type: 'text', text: note }); }
    return res;
  };
  for (const t of core ? list.filter((x) => CORE_TOOLS.includes(x.name)) : list) offer(t.name, t.title, t.description, slimSchema(toolJsonSchema(t)), hintsOf(t), (args) => runTool(t.name, args));
  if (core) {
    const rest = list.filter((t) => !CORE_TOOLS.includes(t.name));
    offer('more_tools', 'Find more tools', `UstaPDF has ${rest.length} more tools: signing, watermarks, page numbers, stamps, comments, forms, tables, compression, PDF/A, passwords, attachments, bookmarks, 3D, batches and more. Without names: the list of them. With names: how each is called. Then use run_tool.`, {
      type: 'object', properties: { names: { type: 'array', items: { type: 'string' }, description: 'Tools to describe in full' } },
    }, { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false }, async (a) => {
      const extra = Object.keys(a ?? {}).filter((k) => k !== 'names');
      if (extra.length) return toMcp({ isError: true, text: `more_tools has no argument "${extra[0]}". Known: names` });
      if (!a?.names?.length) return toMcp({ text: [...new Set(rest.map((t) => t.category))].map((c) => `${c}: ${rest.filter((t) => t.category === c).map((t) => t.name).join(', ')}`).join('\n') });
      return toMcp({ text: a.names.map((n: string) => { const t = list.find((x) => x.name === n); return t ? `${t.name}: ${t.description}\nargs: ${JSON.stringify(slimSchema(toolJsonSchema(t)))}` : `${n}: no such tool`; }).join('\n\n') });
    });
    offer('run_tool', 'Run another tool', 'Run a tool that is not in this list, by name (see more_tools).', {
      type: 'object', properties: { name: { type: 'string' }, args: { type: 'object', description: 'As more_tools describes them' } }, required: ['name'],
    }, { readOnlyHint: false, destructiveHint: true, idempotentHint: false, openWorldHint: true }, (a) => runTool(String(a?.name ?? ''), a?.args ?? {}));
  }
  server.server.setRequestHandler(ListToolsRequestSchema, async () => ({ tools: [...offered.values()].map((t) => t.def) as any }));
  server.server.setRequestHandler(CallToolRequestSchema, async (req) => {
    const t = offered.get(req.params.name);
    // an unknown name: callTool says which one is near
    if (!t) return toMcp(offered.size && !toolMap.has(req.params.name) ? await callTool(req.params.name, {}, ctx) : { isError: true, text: `${req.params.name} is not available here${core ? ': call it with run_tool' : ''}` });
    try { return await t.run(req.params.arguments ?? {}); } catch (e: any) { return toMcp({ isError: true, text: e?.message ?? String(e) }); }
  });

  /* ---------------------------------------------------------------- live editor tools */
  if (o.bridge) {
    const bridge = o.bridge;
    offer('editor_status', 'Editor status',
      'Is the UstaPDF editor open and connected? Which document and page is the user looking at, and what text have they selected? Use this to understand "this page" / "the selected text".',
      { type: 'object', properties: {} }, { readOnlyHint: true }, async () => {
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
      offer('open_editor', 'Open the editor',
        'Open the UstaPDF editor in the user\'s web browser so they can watch and take part in the edits live. Only when the user wants to see the document.',
        { type: 'object', properties: {} }, { readOnlyHint: true, openWorldHint: true }, async () => {
        if (bridge.connected) return toMcp({ text: `The editor is already open (${bridge.connected} window${bridge.connected > 1 ? 's' : ''}).` });
        openUrl(url);
        return toMcp({ text: `Opened ${url} in the browser. It shows all open documents and live changes.` });
      });
    }
    const showInput = z.object({ doc: z.string().optional(), page: z.number().int().min(1), rects: z.array(z.object({ x: z.number(), y: z.number(), width: z.number(), height: z.number() })).optional(), message: z.string().optional() });
    offer('show_in_editor', 'Show page in editor',
      'Scroll the user\'s editor to a page and optionally flash areas (rects in points, top-left origin), with a short message.',
      slimSchema(z.toJSONSchema(showInput, { target: 'draft-7' })), { readOnlyHint: true }, async (raw) => {
      const extra = unknownArgs(showInput, raw);
      if (extra.length) { const u = describeUnknown('show_in_editor', extra); return toMcp({ isError: true, text: `${u.message}\nNext: ${u.next}` }); }
      const p = showInput.safeParse(raw);
      if (!p.success) return toMcp({ isError: true, text: `Invalid arguments for show_in_editor: ${p.error.issues.map((i) => `${i.path.join('.')}: ${i.message}`).join('; ')}` });
      const a = p.data;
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
    `Open "${a.file}". If a tool reports pages without readable text, run ocr on them first. Run find_sensitive_data, then read get_text for people and addresses in running text (that list holds only labelled ones). Call redact with preview=true: names for the people, queries for other texts, sensitive for the kinds. Show me the list grouped by page and wait for my confirmation. Then run the same call without preview, act on every ⚠ line, verify with search_text and render_page that nothing remains, run sanitize, and save_pdf as a new "-redacted" file.`);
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
