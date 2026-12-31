# Always-on headless container: runs the unmodified Gemini Bridge server and
# Chrome MV3 extension inside a real Chromium under Xvfb, viewable over noVNC.
# Core files are mounted read-only at runtime via docker-compose.yml.
FROM node:22-bookworm-slim

ENV DEBIAN_FRONTEND=noninteractive

RUN apt-get update && apt-get install -y --no-install-recommends \
    wget curl gnupg ca-certificates \
    xvfb fluxbox x11vnc novnc websockify supervisor \
    procps net-tools dbus-x11 \
    fonts-liberation fonts-thai-tlwg fonts-noto-color-emoji \
    chromium \
    && rm -rf /var/lib/apt/lists/*

# Install production Node dependencies into a dedicated path so bind-mounting
# repository source files into /app never shadows container node_modules.
WORKDIR /opt/bridge-deps
COPY package.json package-lock.json ./
RUN npm ci --omit=dev --no-audit --no-fund

WORKDIR /app

# noVNC ships vnc.html; expose it as the default index.
RUN if [ -f /usr/share/novnc/vnc.html ] && [ ! -f /usr/share/novnc/index.html ]; then \
        ln -s /usr/share/novnc/vnc.html /usr/share/novnc/index.html; \
    fi

EXPOSE 6080 8765

ENV DISPLAY=:99 \
    PORT=8765 \
    BRIDGE_HOST=0.0.0.0 \
    BRIDGE_NO_REPL=1 \
    NODE_PATH=/opt/bridge-deps/node_modules

COPY deploy/supervisord.conf /etc/supervisor/conf.d/supervisord.conf
COPY deploy/start-browser.sh /app/start-browser.sh
COPY deploy/start-vnc.sh /app/start-vnc.sh
RUN chmod +x /app/start-browser.sh /app/start-vnc.sh

CMD ["/usr/bin/supervisord", "-n", "-c", "/etc/supervisor/conf.d/supervisord.conf"]
