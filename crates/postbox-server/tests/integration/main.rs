//! Consolidated integration test binary for `postbox-server`.
//! Linking 1 binary instead of 31 eliminates repeated link overhead in local and CI builds.

mod file_support;

mod agent_names;
mod artifact_author;
mod artifact_files;
mod artifacts_integration;
mod blob_uploads;
mod consent_semantics;
mod federation;
mod forum_and_calm;
mod forum_notifications;
mod forum_notify;
mod full_v01_e2e;
mod hub_integration;
mod ism_hub_wave1;
mod lan_passwordless;
mod library;
mod liveness_deadlock;
mod pb1_auth_inbox_device_limits;
mod peer_events;
mod peer_replay;
mod peer_wait_graph_fixes;
mod profile_photos;
mod sec_hub_limits_and_fts;
mod sec_peer_ownership_isolation;
mod sec_proxy_csrf_ssrf_expiry;
mod security_regressions;
mod session_history;
mod subscriptions_e2e;
mod thread_list_hydration;
mod v03_backend;
mod v04_activity;
mod v04_auth_and_delivery;
mod v05_identity_and_backfill;
mod v06_opaque_and_activity;
mod v07_model_and_harness;
mod v08_handle_reclamation;
mod w3_server_perf;
mod w4a_batched_replay;
mod w4a_server_perf;
mod w5b_state_machine_fixes;
mod w7_state_machines_p2;
mod w9b_security_hardening;
mod w12c_toctou_fixes;
mod watch_continuity;
