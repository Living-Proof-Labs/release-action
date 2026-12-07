# SPDX-License-Identifier: Apache-2.0
FROM node:24.22.3-bookworm-slim@sha256:873f586f3794f52281bd039bf02c048a0be08fde619338f9941bad1eb6b34530 AS tooling
LABEL org.opencontainers.image.title="release-action"
RUN apt-get update && apt-get install -y --no-install-recommends git ca-certificates curl python3 && rm -rf /var/lib/apt/lists/*
COPY tools/tooling/install-task.sh /tmp/install-task.sh
RUN --mount=type=secret,id=ca,required=false \
    if [ -f /run/secrets/ca ]; then export CURL_CA_BUNDLE=/run/secrets/ca; fi; \
    bash /tmp/install-task.sh && rm /tmp/install-task.sh
WORKDIR /work
COPY .github/actions/semantic-release/package*.json .github/actions/semantic-release/
RUN --mount=type=secret,id=ca,required=false \
    if [ -f /run/secrets/ca ]; then export NODE_EXTRA_CA_CERTS=/run/secrets/ca; fi; \
    npm ci --prefix .github/actions/semantic-release --ignore-scripts
COPY . .
CMD ["task", "verify"]
