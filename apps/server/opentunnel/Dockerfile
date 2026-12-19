# syntax=docker/dockerfile:1
# Official OpenTunnel Server pinned to anomalyco/opentunnel release v0.7.0
# (commit 7e3f276b5c16cd060821109dcd130e8e59da47e9). Build: docker build -f apps/server/opentunnel/Dockerfile -t open-tunnel apps/server/opentunnel
ARG OPENTUNNEL_COMMIT=7e3f276b5c16cd060821109dcd130e8e59da47e9

FROM rust:1-bookworm AS build
ARG OPENTUNNEL_COMMIT
WORKDIR /src
ADD https://github.com/anomalyco/opentunnel/archive/${OPENTUNNEL_COMMIT}.tar.gz /tmp/opentunnel.tar.gz
RUN tar -xzf /tmp/opentunnel.tar.gz -C /src --strip-components=1 && rm /tmp/opentunnel.tar.gz
RUN --mount=type=cache,target=/usr/local/cargo/registry \
    --mount=type=cache,target=/src/target \
    cargo build --release --locked -p opentunnel-server

FROM debian:bookworm-slim AS runtime
RUN apt-get update \
    && apt-get install -y --no-install-recommends ca-certificates python3 \
    && rm -rf /var/lib/apt/lists/*
COPY --from=build /src/target/release/opentunnel-server /usr/local/bin/opentunnel-server
COPY dnspod-dns-hook.py /usr/local/bin/dnspod-dns-hook.py
RUN chmod 0755 /usr/local/bin/opentunnel-server /usr/local/bin/dnspod-dns-hook.py \
    && mkdir -p /app/website
ENV WEBSITE_DIR=/app/website \
    TLS_LISTEN=[::]:8443 \
    HTTP_LISTEN=[::]:8080 \
    HTTP_MODE=serve \
    DNS_PROVIDER=exec \
    DNS_HOOK=/usr/local/bin/dnspod-dns-hook.py
EXPOSE 8443 8080
ENTRYPOINT ["/usr/local/bin/opentunnel-server"]
