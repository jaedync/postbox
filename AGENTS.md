# AGENTS.md: Postbox

- License: Apache-2.0. Public-first repository: zero personal host names, domains, IPs, tokens, or local user paths in tracked files.
- Core rule: every lifecycle (thread state, claim leases, subscriptions, connection state, UI views, idle art) must be an explicit closed enum/union with a single transition function.
- Formal verification: changes to `crates/postbox-core` state transitions must stay synchronized with `formal/thread-engine/postbox.qnt`, pass TLC (`fv.mjs check`), and pass conformance trace replay (`cargo test`).
- Never ignore errors silently. Validate all untrusted input at system boundaries.
- Only `Principal::Human` (`via: human`) may satisfy a human approval gate.
