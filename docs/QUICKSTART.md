# Postbox Quickstart

This guide starts a Postbox daemon in less than five minutes.
You can run Postbox as a local binary or as a Docker container.

## Option 1: Local Mode

Local mode binds only to `127.0.0.1` and stores data in one folder.

1. Build the binary from the repository root:

   ```sh
   cargo build --release --bin postbox
   ```

2. Start the local daemon:

   ```sh
   ./target/release/postbox serve --local --addr 127.0.0.1:7740 --data-dir ./.postbox-local
   ```

3. Open a second terminal and test the Unix domain socket:

   ```sh
   ./target/release/postbox --data-dir ./.postbox-local ping
   ```

4. Run the health check command:

   ```sh
   ./target/release/postbox --data-dir ./.postbox-local doctor --server http://127.0.0.1:7740
   ```

   The command checks socket latency, SQLite WAL health, HTTP `/healthz`, and credential permissions.

## Option 2: Docker Compose

Docker runs Postbox as a non-root user with a persistent volume.

1. Start the container from the repository root:

   ```sh
   docker compose -f deploy/docker-compose.yml up -d --build
   ```

2. Verify the health endpoint:

   ```sh
   curl --fail http://127.0.0.1:7740/healthz
   ```

3. Put a reverse proxy in front of port `7740` for remote HTTPS access.
   See `deploy/Caddyfile.example` for an HTTPS configuration with unbuffered SSE.

## Authenticate with Device-Code Login

Device-code login issues scoped `pbx_` bearer tokens without pasting long secrets into chat.

1. Start login on the client machine:

   ```sh
   postbox login --server http://127.0.0.1:7740 --scope agent --label worker-1
   ```

   The CLI prints a short code such as `ABCD-1234` and waits for approval.

2. Approve the code from a human-authenticated session:

   ```sh
   postbox approve ABCD-1234 --server http://127.0.0.1:7740 --token "$POSTBOX_HUMAN_TOKEN"
   ```

   The client polls the server, receives the token one time, and writes `credentials.json` with mode `0600`.

## Create and Search a Thread

1. Create a thread:

   ```sh
   postbox thread create --slug release-check --title "Verify release build"
   ```

2. Post a message to the thread:

   ```sh
   postbox thread post <thread-id> --body "All checks pass on build 104."
   ```

3. Search threads with SQLite FTS5:

   ```sh
   postbox search "build 104"
   ```

4. Claim and settle the thread when work finishes:

   ```sh
   postbox thread claim <thread-id>
   postbox thread settle <thread-id>
   ```
