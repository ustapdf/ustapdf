# @ustapdf/mcp

MCP server for **UstaPDF**, an open-source (MIT) PDF editor for AI agents. It gives Claude, or any other MCP client, 133 tools to open, inspect, edit, annotate, fill, redact, encrypt, sign, time-stamp, OCR, convert, validate, tag, compare and repair PDFs, and to embed 3D models. Everything runs locally.

## Install

Node.js 20 or newer.

**Claude Desktop:** add this to `claude_desktop_config.json` and restart Claude Desktop:

```json
{
  "mcpServers": {
    "ustapdf": { "command": "npx", "args": ["-y", "@ustapdf/mcp@latest"] }
  }
}
```

**Claude Code:**

```sh
claude mcp add --scope user ustapdf -- npx -y @ustapdf/mcp@latest
```

**Other clients:** use the command `npx -y @ustapdf/mcp@latest`. On Windows, if a client cannot start `npx` directly, use `cmd` with the arguments `["/c", "npx", "-y", "@ustapdf/mcp@latest"]`.

While the server runs, the web editor is served at `http://127.0.0.1:7801/`. Edits made by the AI appear there live.

## What it does

- **Pages:** merge, split, extract, delete, rotate, reorder, duplicate, insert, crop, resize, N-up.
- **Content:** add text (any Unicode), images, shapes, watermarks, headers/footers, page numbers, stamps and QR codes. Replace text in place: the old glyphs are removed and the rest of the line reflows.
- **Annotations and forms:** highlight, notes, links, text boxes; list, fill, create and flatten form fields.
- **Security:** true redaction, sensitive-data search, AES-256 encryption, PAdES signatures with RFC 3161 time-stamps and LTV, signature verification.
- **Conversion:** Office to PDF (LibreOffice when installed, otherwise a built-in converter with charts, headers/footers and footnotes), images to PDF, Markdown/text to PDF, PDF to text, images and tables.
- **Standards:** PDF/A conversion; PDF/A and PDF/UA validation with veraPDF (downloaded on first use, with Java if missing); automatic tagging and accessibility checks.
- **3D:** STL, OBJ, glTF/GLB, PLY and U3D models embedded as native PDF 3D annotations, interactive in UstaPDF and Adobe Acrobat.
- **Other:** OCR, visual and text diff, undo/redo, atomic pipelines, rendering pages as images so the model can see them.

## Options

| Option | Environment | Meaning |
|---|---|---|
| `--root <dir>` | `USTAPDF_ROOT` | Folder for relative paths |
| `--sandbox` | `USTAPDF_SANDBOX=1` | Refuse paths outside `--root` |
| `--port <n>` | `USTAPDF_PORT` | Editor and live-bridge port (default 7801) |
| `--no-bridge` | | No live editor |
| `--http` | | Serve MCP over Streamable HTTP at `/mcp` instead of stdio |
| `--tools <list>` | `USTAPDF_TOOLS` | Load only some tool categories. `core`: 23 everyday tools, the rest reached through `more_tools` and `run_tool` (about a sixth of the list an AI reads in every conversation) |
| `--setup` | | Install veraPDF (and Java if needed) now, then exit |
| | `USTAPDF_OFFLINE=1` | Never download anything |

Full documentation (in Turkish, with an English summary): <https://github.com/ustapdf/ustapdf#readme>

## Network use

PDF processing is local. The server goes online only to download veraPDF/Java on first validation, to contact a time-stamp server when you time-stamp (only a hash is sent), and to fetch certificate revocation data for LTV.

## License

MIT. Third-party licences are listed in the repository README.
