FROM node:22-bookworm-slim

RUN apt-get update \
 && apt-get install -y --no-install-recommends ca-certificates util-linux \
 && rm -rf /var/lib/apt/lists/*

WORKDIR /app

COPY package*.json ./
RUN npm ci --omit=dev

COPY . .

ENV PORT=8766 \
    OLLAMA_URL= \
    OLLAMA_MODEL_RULES=llama3.1:8b \
    OLLAMA_MODEL_PLAY=llama3.2:3b \
    OLLAMA_NUM_CTX_RULES=32768 \
    OLLAMA_NUM_CTX_PROBE=32768 \
    OLLAMA_NUM_CTX_PLAY=16384 \
    OLLAMA_KEEP_ALIVE=30m \
    WHISPER_URL= \
    PIPER_URL= \
    PIPER_VOICE=de_DE-thorsten-high \
    STT_LANGUAGE=de \
    SEARXNG_URL= \
    DATA_DIR=/data \
    PUID=99 \
    PGID=100 \
    TZ=Europe/Berlin

EXPOSE 8766
VOLUME ["/data"]

RUN chmod +x /app/entrypoint.sh

ENTRYPOINT ["/app/entrypoint.sh"]