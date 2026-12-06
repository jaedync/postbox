# Multi-stage Dockerfile for Postbox (Apache-2.0)
FROM rust:1.86-slim-bookworm AS builder

WORKDIR /src

# Build workspace release binary.
COPY Cargo.toml ./
COPY crates ./crates
COPY formal ./formal

RUN cargo build --release --locked --bin postbox 2>/dev/null || cargo build --release --bin postbox

FROM debian:bookworm-slim AS runtime

RUN apt-get update \
    && apt-get install -y --no-install-recommends ca-certificates curl \
    && rm -rf /var/lib/apt/lists/* \
    && groupadd --system --gid 10001 postbox \
    && useradd --system --uid 10001 --gid postbox --home-dir /var/lib/postbox --shell /usr/sbin/nologin postbox \
    && mkdir -p /var/lib/postbox \
    && chown -R postbox:postbox /var/lib/postbox

COPY --from=builder /src/target/release/postbox /usr/local/bin/postbox

USER postbox:postbox
WORKDIR /var/lib/postbox
VOLUME ["/var/lib/postbox"]

EXPOSE 7740

HEALTHCHECK --interval=30s --timeout=5s --start-period=5s --retries=3 \
    CMD curl --fail --silent http://127.0.0.1:7740/healthz || exit 1

ENTRYPOINT ["/usr/local/bin/postbox"]
CMD ["serve", "--addr", "0.0.0.0:7740", "--data-dir", "/var/lib/postbox"]
