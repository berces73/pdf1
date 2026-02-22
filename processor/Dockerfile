FROM node:20-slim

# Sistem bağımlılıkları
RUN apt-get update && apt-get install -y --no-install-recommends \
    ghostscript \
    qpdf \
    libreoffice \
    unoconv \
    tesseract-ocr \
    tesseract-ocr-eng \
    tesseract-ocr-tur \
    ca-certificates \
    fonts-dejavu-core \
    && rm -rf /var/lib/apt/lists/*

# GS + qpdf versiyonlarını doğrula
RUN gs --version && qpdf --version && tesseract --version && soffice --version || true

WORKDIR /app

# Bağımlılıklar önce (layer cache için)
COPY package.json package-lock.json* ./
RUN npm ci --omit=dev

# Uygulama
COPY src/ ./src/

# Güvenlik: root olarak çalışma
RUN groupadd -r processor && useradd -r -g processor processor \
    && chown -R processor:processor /app

# Temp dizin (geçici PDF'ler için)
RUN mkdir -p /tmp/pdf-work && chown processor:processor /tmp/pdf-work

USER processor

EXPOSE 3001

ENV NODE_ENV=production \
    PORT=3001 \
    MAX_CONCURRENT_JOBS=2 \
    MAX_FILE_MB=50 \
    MAX_QUEUE_SIZE=20

# Memory limit — container seviyesinde (docker run --memory=512m ile de ayarlanabilir)
# GS zaten -dMaxBitmap ile sınırlı

HEALTHCHECK --interval=30s --timeout=5s --start-period=15s --retries=3 \
    CMD node -e "require('http').get('http://localhost:3001/health', r => { \
        let d=''; r.on('data',c=>d+=c); r.on('end',()=>{ \
        const j=JSON.parse(d); process.exit(j.ok?0:1); }); \
    }).on('error',()=>process.exit(1))"

CMD ["node", "src/server.js"]
