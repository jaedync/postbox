# Deployment Templates

The `deploy/` folder holds production templates for containers, systemd, Caddy reverse proxies, and WAL-safe backups.
Read the [Deployment Guide](../docs/DEPLOYMENT.md) for full tailnet hub setup instructions.

## Files

| File | Purpose |
| :--- | :--- |
| `Dockerfile` | Multi-stage non-root container build for the `postbox` binary. |
| `docker-compose.yml` | Hardened single-container Compose stack with read-only root and persistent data volume. |
| `postbox.service.example` | Hardened systemd unit starting `postbox serve --mode hub` on loopback. |
| `Caddyfile.example` | Basic HTTPS reverse proxy with `flush_interval -1` for SSE and `/api/wait`. |
| `Caddyfile.tailnet.example` | Tailnet-only HTTPS reverse proxy with `remote_ip` allowlist (`100.64.0.0/10`, `fd7a:115c:a1e0::/48`). |
| `postbox-backup.sh` | Atomic WAL-safe SQLite snapshot script with optional encrypted `restic` upload. |

## Security Rules

Keep Postbox bound to `127.0.0.1:7740` behind your reverse proxy.
Keep `flush_interval -1` in Caddy so SSE frames stream without proxy buffering.
Never store real tokens, host names, or credentials in tracked deployment files.

## See Also

- [Project Overview](../README.md)
- [Documentation Index](../docs/README.md)
- [Deployment Guide](../docs/DEPLOYMENT.md)
- [Quickstart](../docs/QUICKSTART.md)
