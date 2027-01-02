FROM node:24-trixie-slim

# gh comes from GitHub's own repository: Debian's stays on the version it froze.
RUN apt-get update \
 && apt-get install -y --no-install-recommends ca-certificates curl \
 && install -d -m 755 /etc/apt/keyrings \
 && curl -fsSL -o /etc/apt/keyrings/githubcli-archive-keyring.gpg https://cli.github.com/packages/githubcli-archive-keyring.gpg \
 && chmod go+r /etc/apt/keyrings/githubcli-archive-keyring.gpg \
 && echo "deb [arch=$(dpkg --print-architecture) signed-by=/etc/apt/keyrings/githubcli-archive-keyring.gpg] https://cli.github.com/packages stable main" > /etc/apt/sources.list.d/github-cli.list \
 && apt-get update \
 && apt-get install -y --no-install-recommends git gh ripgrep \
      iputils-ping procps tree file python3 python3-venv \
 && rm -rf /var/lib/apt/lists/*

# A headed Chromium per Clot: TigerVNC serves the screen, socat publishes the
# debugging port (Chromium binds it to loopback). Keyed by BROWSER_REFRESH so a
# weekly rebuild picks up Chromium security updates; sits before Claude Code,
# the layer that changes most.
ARG BROWSER_REFRESH=none
RUN echo "browser refresh: ${BROWSER_REFRESH}"  && apt-get update  && apt-get install -y --no-install-recommends chromium tigervnc-standalone-server       socat x11-xserver-utils fonts-noto-core fonts-noto-cjk fonts-noto-color-emoji fonts-liberation  && rm -rf /var/lib/apt/lists/*
RUN mkdir -p -m 1777 /tmp/.X11-unix
COPY browser/policies.json /etc/chromium/policies/managed/clots.json
COPY browser/clot-browser /usr/local/bin/clot-browser
RUN chmod 755 /usr/local/bin/clot-browser

# bun and uv/uvx, beside node's npx, so a contained MCP server of any of those runs in this image. Pinned: a bump is a change here.
COPY --from=oven/bun:1.4.5-slim /usr/local/bin/bun /usr/local/bin/bun
RUN ln -s bun /usr/local/bin/bunx
COPY --from=ghcr.io/astral-sh/uv:0.13.12 /uv /uvx /usr/local/bin/

# The installer puts Claude Code in the installing user's home. A Clot's home is
# a volume that would hide it, so the binary moves to /usr/local/bin, and the
# image, not the Clot, decides the version.
WORKDIR /tmp
RUN curl -fsSL https://claude.ai/install.sh | bash \
 && install -m 755 "$(readlink -f /root/.local/bin/claude)" /usr/local/bin/claude \
 && rm -rf /root/.local /root/.claude /root/.claude.json
ENV DISABLE_AUTOUPDATER=1

# What works on files and runs commands here for the Clot's sessions on the engine (src/engine/clot-tools.ts, shell.ts).
COPY --chmod=644 clot-tools.mjs clot-run.mjs clot-confine.sh /usr/local/lib/

RUN useradd -m -u 1001 clot \
 && mkdir -p /workspace \
 && chown clot:clot /workspace

USER clot
WORKDIR /workspace
CMD ["sleep", "infinity"]
