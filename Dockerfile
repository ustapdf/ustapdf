# UstaPDF server: REST API (/api/v1), MCP over HTTP (/mcp) and the web editor, with LibreOffice,
# veraPDF and OCR data (Turkish + English) included. See docs/DOCKER.md.
#
#   docker build -t ustapdf .
#   docker run -p 7801:7801 -e USTAPDF_API_KEYS=<key> -v ustapdf-data:/data ustapdf

FROM node:22-bookworm AS build
WORKDIR /app
ENV ELECTRON_SKIP_BINARY_DOWNLOAD=1
COPY package.json package-lock.json ./
COPY packages/core/package.json packages/core/
COPY packages/mcp/package.json packages/mcp/
COPY apps/editor/package.json apps/editor/
COPY apps/mobile/package.json apps/mobile/
RUN npm ci
COPY . .
RUN npm run build \
 && npm prune --omit=dev \
 && rm -rf apps/editor/src apps/editor/electron apps/editor/public packages/*/src

FROM node:22-bookworm-slim
ARG DEBIAN_FRONTEND=noninteractive
RUN apt-get update \
 && apt-get install -y --no-install-recommends \
      libreoffice-writer-nogui libreoffice-calc-nogui libreoffice-impress-nogui \
      openjdk-17-jre-headless fonts-noto-core fonts-dejavu-core ca-certificates \
 && rm -rf /var/lib/apt/lists/*
WORKDIR /app
COPY --from=build /app /app
# veraPDF, and the OCR language data, are fetched at build time so the container needs no internet
ENV USTAPDF_VENDOR_DIR=/opt/ustapdf USTAPDF_TESSDATA=/opt/ustapdf/tessdata
RUN USTAPDF_CACHE=/opt/ustapdf node packages/mcp/dist/cli.js --setup \
 && mkdir -p /opt/ustapdf/tessdata \
 && cd packages/mcp && node -e "import('tesseract.js').then(async(T)=>{const w=await (T.default??T).createWorker(['tur','eng'],1,{cachePath:'/opt/ustapdf/tessdata',logger:()=>{}});await w.terminate()})"

RUN useradd --system --uid 10001 --home /data ustapdf && mkdir -p /data/files && chown -R ustapdf /data
USER ustapdf
VOLUME /data
ENV USTAPDF_CACHE=/data USTAPDF_ROOT=/data/files USTAPDF_SANDBOX=1 USTAPDF_OFFLINE=1 \
    USTAPDF_HOST=0.0.0.0 USTAPDF_PORT=7801 USTAPDF_API=1 USTAPDF_SOFFICE=/usr/bin/soffice \
    NODE_ENV=production
EXPOSE 7801
HEALTHCHECK --interval=30s --timeout=5s CMD node -e "fetch('http://127.0.0.1:7801/health').then(r=>process.exit(r.ok?0:1),()=>process.exit(1))"
ENTRYPOINT ["node", "/app/packages/mcp/dist/cli.js"]
CMD ["--http", "--api"]
