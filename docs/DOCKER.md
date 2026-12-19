# UstaPDF in Docker

One image serves the REST API (`/api/v1`), MCP over Streamable HTTP (`/mcp`) and the web editor (`/`).
LibreOffice (Office → PDF), veraPDF with Java (PDF/A, PDF/UA checks) and the OCR data for Turkish and
English are inside, so the container needs no internet access.

```
docker build -t ustapdf .
docker run -d -p 7801:7801 -e USTAPDF_API_KEYS=<long random key> -v ustapdf-data:/data ustapdf
curl -H "Authorization: Bearer <key>" -F file=@a.pdf -F 'args={"angle":90}' \
     -H 'Accept: application/pdf' http://localhost:7801/api/v1/rotate_pages -o b.pdf
```

The server listens on 0.0.0.0 inside the container and **does not start without an API key**. Give
keys with `USTAPDF_API_KEYS` (comma list), or create named keys with a tool allow-list and a rate
limit, which are stored hashed in the volume:

```
docker run --rm -v ustapdf-data:/data ustapdf --new-api-key ekip --key-tools ocr,get_text --key-rate 60
```

MCP clients connect to `http://<host>:7801/mcp` with the header `Authorization: Bearer <key>`.
Put a TLS proxy (Caddy, nginx, Traefik) in front of it when it is reachable from outside.

## Volumes

| Path | Holds |
|---|---|
| `/data` | API keys (`api-keys.json`), saved workflows, caches |
| `/data/files` | The folder MCP tools may read and write (`--sandbox`: nothing outside it). The REST API never touches it: files come with the request and go back in the response. |

## Environment

| Variable | Default | |
|---|---|---|
| `USTAPDF_API_KEYS` | — | Comma list of accepted keys |
| `USTAPDF_PORT` | `7801` | |
| `USTAPDF_TOOLS` | `all` | Tool categories to offer |
| `USTAPDF_READ_PAGES`, `USTAPDF_READ_IMAGES`, `USTAPDF_READ_MAX_PAGES` | — | Limit what an AI client may read over MCP |
| `USTAPDF_TSA_URL`, `_USER`, `_PASSWORD` | — | Own time-stamp server |

Only the REST API: `docker run … ustapdf --api`. Only MCP: `docker run … ustapdf --http`.
