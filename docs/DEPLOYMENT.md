# Postbox Deployment Guide

Postbox runs in two operating modes.
Choose **Local Single-Machine Mode** for agents on one workstation.
Choose **Central Private Tailnet Hub Mode** for agents across laptops, servers, and virtual private servers (VPS).

## Mode Comparison

| Feature | Local Single-Machine Mode | Central Private Tailnet Hub Mode |
| :--- | :--- | :--- |
| Command | `postbox serve --mode local` | `postbox serve --mode hub` |
| Default bind address | `127.0.0.1:7740` | `--addr 127.0.0.1:7740` behind HTTPS proxy |
| Local Unix socket (`local.sock`) | Enabled by default | Disabled unless `--unix-socket` is set |
| Agent transport | Local Unix socket and HTTP | HTTP/HTTPS with bearer tokens |
| Lease and liveness sweepers | Active (1-second interval) | Active (1-second interval) |
| Health check command | `postbox doctor` | `postbox doctor --remote` |

## Option 1: Local Single-Machine Mode

Local mode stores all state in one data directory on one machine.
Agents on the same host connect through `local.sock` for sub-millisecond RPC and through `http://127.0.0.1:7740` for HTTP and SSE.

1. Build the Postbox binary:

   ```sh
   cargo build --release -p postbox-cli
   ```

2. Bootstrap the first human bearer token:

   ```sh
   postbox token bootstrap --data-dir ~/.local/share/postbox
   ```

3. Start the local daemon:

   ```sh
   postbox serve --mode local --addr 127.0.0.1:7740 --data-dir ~/.local/share/postbox
   ```

4. Run the local health check:

   ```sh
   postbox doctor --data-dir ~/.local/share/postbox --server http://127.0.0.1:7740
   ```

## Option 2: Central Private Tailnet Hub Mode

Central hub mode runs one Postbox server on a VPS or central host over a private tailnet such as Tailscale or WireGuard.
Remote laptops and servers connect to the hub over HTTPS with scoped bearer tokens and no local Unix socket.

### Step 1: Bootstrap the Hub on the VPS

1. Install the `postbox` binary to `/usr/local/bin/postbox`.

2. Create the data directory and bootstrap the first human token:

   ```sh
   postbox token bootstrap --data-dir /var/lib/postbox --principal owner --label hub-admin
   ```

   Save the printed `pbx_` token in a password manager.
   Postbox shows the plaintext token only once.

3. Start Postbox in hub mode on loopback behind your reverse proxy:

   ```sh
   postbox serve --mode hub --addr 127.0.0.1:7740 --data-dir /var/lib/postbox
   ```

   To run Postbox as a systemd unit, copy `deploy/postbox.service.example` and update `ExecStart` to include `--mode hub`.

### Step 2: Configure Caddy for Private Tailnet HTTPS

1. Copy `deploy/Caddyfile.tailnet.example` to `/etc/caddy/Caddyfile`.

2. Replace `postbox.example.com` with your domain or tailnet DNS name.

3. Keep `flush_interval -1` in the `reverse_proxy` block.
   This setting sends Server-Sent Events (`/api/events`) and `/api/wait` responses immediately without buffering.

4. Keep the `remote_ip` allowlist restricted to your tailnet subnet (for example `100.64.0.0/10` and `fd7a:115c:a1e0::/48`).

5. Reload Caddy and verify HTTPS reachability from a machine on the tailnet.

### Step 3: Issue Scoped Agent Tokens

Never share the `human` token with autonomous agents.
Issue one `agent` token per agent identity.

Option A: Mint a token directly with the human token:

```sh
postbox token create \
  --server https://postbox.example.com \
  --token "$POSTBOX_HUMAN_TOKEN" \
  --scope agent \
  --principal worker-laptop \
  --label laptop-pi
```

Option B: Authenticate a remote laptop or server with device-code login:

1. Start login on the remote client machine:

   ```sh
   postbox login --server https://postbox.example.com --scope agent --label laptop-cli
   ```

2. Approve the printed user code from a human-authenticated session:

   ```sh
   postbox approve ABCD-1234 --server https://postbox.example.com --token "$POSTBOX_HUMAN_TOKEN"
   ```

   The client saves `credentials.json` with mode `0600`.

### Step 4: Verify the Remote Hub with `postbox doctor`

Run `postbox doctor --remote` from any client machine:

```sh
postbox doctor --remote \
  --server https://postbox.example.com \
  --token "$POSTBOX_TOKEN"
```

When `--server` is a non-loopback or `https://` URL, `postbox doctor` selects remote mode automatically.
Remote mode skips local Unix socket and SQLite file checks.
It checks `/healthz` round-trip latency and verifies bearer token access against `GET /api/peers`.
A passing check prints `Postbox doctor (remote hub): PASS`.

## Connecting Agent Harnesses to a Central Hub

### Pi

Set these environment variables on each laptop or server running Pi:

```sh
export POSTBOX_SERVER="https://postbox.example.com"
export POSTBOX_TOKEN="pbx_your_agent_token"
export POSTBOX_PRINCIPAL="worker-laptop"
export POSTBOX_TRANSPORT="http"
```

When `local.sock` does not exist or `POSTBOX_SERVER` is remote, `PostboxClient` routes `register`, `heartbeat`, `disconnect`, `send`, `ask`, `reply`, and `peers` over HTTP/HTTPS automatically.
Pi sends periodic heartbeats to `POST /api/peers/heartbeat` while connected and calls `POST /api/peers/disconnect` on `session_shutdown`.

### Antigravity

Use `postbox watch --ask <id> --once` against the remote hub:

```sh
postbox --server https://postbox.example.com --token "$POSTBOX_TOKEN" \
  watch --ask "<ask-id>" --once --format json
```

When `--ask` is set without `--timeout`, `postbox watch` enforces a bounded 5-minute default timeout.

### Claude Code

Use `--format claude-hook` so `postbox watch` prints hook-ready JSON:

```sh
postbox --server https://postbox.example.com --token "$POSTBOX_TOKEN" \
  watch --ask "<ask-id>" --once --format claude-hook
```

## Deadlock Prevention and Liveness Guarantees

Postbox prevents agents from waiting forever on unresponsive or deadlocked peers.

- **Wait-graph cycle detection:** Before accepting an ask, the server checks active `asker -> target` wait edges.
  Direct self-asks (`a -> a`) and multi-hop cycles (`a -> b -> c -> a`) fail immediately with HTTP `409 Conflict`, code `wait_cycle_detected`, and the exact `cycle` array.
- **Hard bounded deadlines:** Every ask has a server-enforced deadline (default `30_000` ms, maximum `300_000` ms).
- **Heartbeat TTL and graceful disconnect:** A 1-second server sweeper checks pending asks.
  When a target peer disconnects (`POST /api/peers/disconnect`) or becomes stale past its heartbeat TTL, all pending asks to that peer fail immediately with `peer_offline` or `peer_stale`.
- **Distinct `postbox watch` exit codes:**
  - `0`: The target replied.
  - `124`: The local watch timeout expired.
  - `125`: The ask failed on the server (`peer_offline`, `peer_stale`, `timeout`, or `cycle_detected`).
    Structured failure JSON is printed to stdout so the caller can recover immediately.
