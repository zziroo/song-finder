# Debian (glibc) tabanı: Claude Code CLI'nin yerel ikilisi için alpine yerine slim seçildi.
FROM node:22-slim
# Motor: Claude Code CLI (başsız kip). Kimlik doğrulama çalışma anında ANTHROPIC_API_KEY ya da CLAUDE_CODE_OAUTH_TOKEN ile gelir.
ARG CLAUDE_CODE_VERSION=2.1.284
RUN npm install -g @anthropic-ai/claude-code@${CLAUDE_CODE_VERSION} && npm cache clean --force
# Ses analizi: önizlemeleri çözmek için ffmpeg (yalnız stdin'den okur).
RUN apt-get update && apt-get install -y --no-install-recommends ffmpeg && rm -rf /var/lib/apt/lists/*
ENV NODE_ENV=production PORT=8080 DATA_DIR=/data CLAUDE_BIN=claude DISABLE_AUTOUPDATER=1
WORKDIR /app
# Tek npm bağımlılığı (@huggingface/transformers, sürümler kilit dosyasında sabit). Kurulum betikleri çalıştırılmaz:
# onnxruntime-node'un CPU ikilisi paketin içindedir.
COPY package.json package-lock.json ./
RUN npm ci --omit=dev --ignore-scripts && npm cache clean --force
# CLAP modeli imaja gömülür (sabit revizyon + SHA-256 denetimi): çalışma anında hiçbir şey indirilmez.
# Yalnız indirme betiği: diğer betikler (scripts/kullanim.js) değişince model yeniden indirilmesin.
COPY scripts/fetch-model.js ./scripts/
RUN node scripts/fetch-model.js /app/models
# Uygulama kodu ve public/ root'a aittir; çalışma kullanıcısı (node) bunları değiştiremez. Yazılabilir tek yer /data.
COPY server.js ./
COPY lib ./lib
COPY public ./public
COPY scripts ./scripts
RUN chmod -R go-w /app && mkdir -p /data && chown node:node /data
USER node
VOLUME /data
EXPOSE 8080
# Sağlık denetimi yapılandırılmış PORT'u kullanır (sabit 8080 değil).
HEALTHCHECK --interval=30s --timeout=3s CMD node -e "fetch('http://127.0.0.1:'+(process.env.PORT||8080)+'/healthz').then(r=>process.exit(r.ok?0:1)).catch(()=>process.exit(1))"
CMD ["node", "server.js"]
