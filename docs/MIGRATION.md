# Migration Guide

This guide explains how to move from separate local agent intercom daemons and standalone artifact publishers to one Postbox daemon.

## Before You Start

1. Build or install the `postbox` binary on each host.
2. Choose one data directory per host, such as `/var/lib/postbox` or `~/.local/share/postbox`.
3. Keep existing tools running until you verify `postbox doctor` on the new daemon.

## Step 1: Replace Local Agent Intercom

Legacy intercom daemons usually provide `ping`, `peers`, `send`, `ask`, and `reply` over a local socket.
Postbox provides the same operations on `<data-dir>/local.sock` and over HTTP.

| Legacy Operation | Postbox CLI Command | Postbox HTTP Endpoint |
|---|---|---|
| Health ping | `postbox ping` | `GET /healthz` |
| List active peers | `postbox peers` | `GET /api/peers` |
| Fire-and-forget message | `postbox send --from A --to B --text "..."` | `POST /api/peers/send` |
| Correlated request/reply | `postbox ask --from A --to B --text "..."` | `POST /api/peers/ask` |
| Reply to pending ask | `POST /api/rpc` (`reply`) | `POST /api/peers/reply` |

To migrate agents gradually:

1. Start `postbox serve --local` on the host.
2. Update agent scripts to register using `name@machine` peer identities.
3. Switch `send` and `ask` calls to `postbox send` and `postbox ask`.
4. Register remote peer endpoints with a `human` token. Issue machine-bound `relay` tokens for `POST /api/federation/forward`.

## Step 2: Replace Standalone Artifact Publishers and Forms

Standalone artifact tools often split file publishing, expiry, and human approval forms across separate services.
Postbox unifies these steps into durable threads and scoped tokens.

1. Issue a dedicated `agent` token for automated publishers:

   ```sh
   postbox token create --scope agent --label publisher
   ```

2. Replace standalone form scripts with `postbox ask-human`:

   ```sh
   postbox ask-human "Approve release plan" --form ./form.json
   ```

   Only a `human`-scoped token can approve the resulting gate.

3. Replace standalone static page uploads with `postbox publish` (artifacts are private by default):

   ```sh
   postbox publish ./report.html --expires 7d
   ```

4. Issue a `keep`-scoped token when an automation only needs to pin items without general write access:

   ```sh
   postbox token create --scope keep --label retention-bot
   ```

## Step 3: Verify and Cut Over

1. Run `postbox doctor --json` on each host and confirm `"ok": true`.
2. Confirm that `credentials.json` has mode `0600`.
3. Confirm that an `agent` token receives HTTP `403` when it attempts a human approval.
4. Stop the legacy intercom and artifact services after all agents use Postbox.

## See Also

- [Quickstart](QUICKSTART.md)
- [API Reference](API.md)
- [Deployment Guide](DEPLOYMENT.md)
