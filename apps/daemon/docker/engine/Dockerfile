# The engine: OpenCode and Claude Code, for every Clot whose sessions run there. No Clot's files are ever in it.
# Built from apps/daemon, since the image also takes engine/.
FROM node:24-trixie-slim

RUN apt-get update \
 && apt-get install -y --no-install-recommends ca-certificates curl procps \
 && rm -rf /var/lib/apt/lists/*

# The same way as the Clot image: the image decides the version, and the home stays empty.
WORKDIR /tmp
RUN curl -fsSL https://claude.ai/install.sh | bash \
 && install -m 755 "$(readlink -f /root/.local/bin/claude)" /usr/local/bin/claude \
 && rm -rf /root/.local /root/.claude /root/.claude.json
ENV DISABLE_AUTOUPDATER=1

# OpenCode's binary, straight from its platform package: the wrapper's install script is not run. A new version is taken
# only with the lock tests passing.
ARG OPENCODE_VERSION=2.7.0
ARG TARGETARCH
RUN case "${TARGETARCH:-$(dpkg --print-architecture)}" in amd64) arch=x64 ;; arm64) arch=arm64 ;; *) exit 1 ;; esac \
 && mkdir /tmp/oc && cd /tmp/oc \
 && npm pack --silent "@opencode/cli-linux-${arch}@${OPENCODE_VERSION}" \
 && tar xzf ./*.tgz \
 && install -m 755 package/bin/opencode /usr/local/bin/opencode \
 && rm -rf /tmp/oc /root/.npm

RUN useradd -m -u 1001 clot \
 && install -d -o clot -g clot /engine /engine/clots /engine/data /engine/run

COPY engine/ /opt/clots/
RUN chmod 755 /opt/clots/relay.mjs /opt/clots/start.sh

ENV XDG_DATA_HOME=/engine/data
USER clot
WORKDIR /engine
CMD ["/opt/clots/start.sh"]
