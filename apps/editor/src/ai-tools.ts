/* Which tools the assistant is given. Providers that speak the OpenAI protocols take at most 128 tools in a request. No DOM here. */

export const TOOL_LIMIT = 128;

/**
 * Tools an assistant inside the editor needs least, the first ones given up first: work on folders and many files,
 * saved workflows, certificates and time stamps, print-shop formats, 3D models, and settings that have their own window.
 */
export const RARE_TOOLS = [
  'search_folder', 'batch_process', 'delete_workflow', 'save_workflow', 'list_workflows', 'run_workflow', 'create_certificate', 'list_signing_certificates',
  'add_ltv', 'timestamp_pdf', 'convert_to_pdfx', 'booklet', 'extract_3d_model', 'list_3d_models', 'add_3d_model', 'set_tab_order', 'set_open_view', 'list_fonts',
  'split_scanned_photos', 'suggest_file_name', 'rename_document', 'show_javascript', 'list_layers', 'set_layers',
];

/** The list as it is when it fits; otherwise without as many of the least needed tools as it takes. */
export function fitTools<T extends { name: string }>(list: T[], limit = TOOL_LIMIT): T[] {
  let over = list.length - limit;
  if (over <= 0) return list;
  const drop = new Set<string>();
  for (const name of RARE_TOOLS) { if (over <= 0) break; if (list.some((t) => t.name === name)) { drop.add(name); over--; } }
  const kept = list.filter((t) => !drop.has(t.name));
  // still too many (the rare list ran out): the last ones go
  return kept.slice(0, limit);
}
