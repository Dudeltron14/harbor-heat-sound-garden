FROM cloudflare/cloudflared:latest AS cloudflared

FROM python:3.12-slim

RUN apt-get update \
    && apt-get install -y --no-install-recommends ca-certificates \
    && rm -rf /var/lib/apt/lists/*

COPY --from=cloudflared /usr/local/bin/cloudflared /usr/local/bin/cloudflared

WORKDIR /app

COPY server.py index.html style.css app.js presets.json entrypoint.sh /app/

RUN sed -i 's/\r$//' /app/entrypoint.sh \
    && chmod +x /app/entrypoint.sh \
    && mkdir -p /sounds /data

ENV PYTHONUNBUFFERED=1 \
    SOUND_GARDEN_HOST=0.0.0.0 \
    SOUND_GARDEN_PORT=8790 \
    SOUND_GARDEN_FOLDERS=/sounds \
    SOUND_GARDEN_DATA_DIR=/data \
    SOUND_GARDEN_READONLY=1 \
    SOUND_GARDEN_NO_OPEN=1

EXPOSE 8790

ENTRYPOINT ["/app/entrypoint.sh"]
