# Formal Verification Models

The `formal/` folder holds the Quint models, TLC check manifests, and verification records for Postbox's core protocols.
CI runs drift checks against both manifests on every pull request.

## Models

| Folder | Model | Covered Area |
| :--- | :--- | :--- |
| [thread-engine/](thread-engine/README.md) | `postbox.qnt` | Thread state machine, exclusive leases, human approval gates, anti-storm hop caps, and Rust trace replay (`2,404,181` states). |
| [auth-toctou/](auth-toctou/README.md) | `postbox_protocol.qnt` | Password rotation CAS, event ticket revocation, passwordless LAN access, delivery monotonicity, and relay isolation. |

## Running Checks

Check drift against the covered Rust files from the repository root:

```sh
./scripts/verify-formal-auth.sh --drift-only
```

To run full TLC model checks and mutants, install Quint `0.33.1` and follow the commands inside each model guide.

## See Also

- [Project Overview](../README.md)
- [Documentation Index](../docs/README.md)
- [Architecture](../docs/ARCHITECTURE.md)
- [Rust Workspace Crates](../crates/README.md)
