FROM node:24.22.3-trixie-slim@sha256:4d00acb4bcc42c454c4eb801526f7ad7f772ea3bd4fd168c5cc2e384abcbb9d4

# Build with deploy/ as the context. The application and its data are separate
# mounts so neither the checkout nor any credentials enter an image layer.
COPY python-requirements.txt /tmp/requirements.txt
RUN apt-get update \
 && apt-get install -y --no-install-recommends ca-certificates fonts-noto-cjk poppler-data poppler-utils python3-venv \
 && rm -rf /var/lib/apt/lists/* \
 && python3 -m venv /opt/python \
 && /opt/python/bin/python3 -m pip install --no-cache-dir -r /tmp/requirements.txt \
 && rm /tmp/requirements.txt \
 && groupmod -n abc node && usermod -l abc -d /home/abc -m node

ENV NODE_ENV=production HOST=0.0.0.0 PORT=18090 \
    FAMILY_PYTHON_BIN=/opt/python/bin/python3 \
    GATEWAY_BIN=/opt/family-agents/bin/family-matrix-gateway \
    DATA_DIR=/var/lib/family-agents
WORKDIR /opt/family-agents
USER abc
CMD ["node", "dist/server/index.js"]
