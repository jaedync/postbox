#!/usr/bin/env python3
"""Unit tests for scripts/check_docs_guide.py."""
from __future__ import annotations

import json
import sys
import tempfile
import unittest
from pathlib import Path

SCRIPTS_DIR = Path(__file__).resolve().parent
REPO_ROOT = SCRIPTS_DIR.parent
if str(SCRIPTS_DIR) not in sys.path:
    sys.path.insert(0, str(SCRIPTS_DIR))

import check_docs_guide as gate  # noqa: E402


def write_tree(root: Path, files: dict[str, str]) -> None:
    for rel, content in files.items():
        path = root / rel
        path.parent.mkdir(parents=True, exist_ok=True)
        path.write_text(content, encoding="utf-8")


def minimal_clean_tree() -> dict[str, str]:
    skill_text = "# Skill\n\nSee [Guide](https://github.com/jaedync/postbox/blob/main/docs/API.md).\n"
    mcp_server = (
        'const SERVER_INFO = { name: "postbox", version: "0.5.0" };\n'
        "export const TOOL_DEFINITIONS = Object.freeze([\n"
        '  { name: "postbox_status" },\n'
        '  { name: "postbox_watch" },\n'
        "]);\n"
    )
    return {
        "Cargo.toml": '[workspace]\n[workspace.package]\nversion = "0.5.0"\n',
        "package.json": json.dumps({"name": "postbox-pi", "version": "0.5.0"}) + "\n",
        "pi/package.json": json.dumps({"name": "pi-postbox", "version": "0.5.0"}) + "\n",
        ".claude-plugin/marketplace.json": json.dumps({
            "metadata": {"version": "0.5.0"},
            "plugins": [{"name": "postbox", "version": "0.5.0"}],
        }) + "\n",
        "plugins/claude-code/.claude-plugin/plugin.json": json.dumps({"name": "postbox", "version": "0.5.0"}) + "\n",
        "plugins/antigravity/plugin.json": json.dumps({"name": "postbox", "version": "0.5.0"}) + "\n",
        "crates/postbox-server/Cargo.toml": '[package]\nname = "postbox-server"\n',
        "crates/postbox-server/src/federation/types.rs": (
            "pub enum TokenScope {\n"
            "    Human,\n"
            "    Agent,\n"
            "    Relay,\n"
            "}\n"
        ),
        "crates/postbox-server/src/lib.rs": (
            'Router::new().route("/api/ping", get(ping).post(pong))'
            '.route("/api/federation/forward", post(fwd))\n'
        ),
        "crates/postbox-server/tests/integration/main.rs": "fn main() {}\n",
        "pi/src/tools.mjs": (
            'const MESSAGE_TOOL = {\n  name: "message",\n};\n'
            'const READ_TOOL = {\n  name: "postbox_read",\n};\n'
            'export const RETIRED_TOOLS = { postbox_send: "message" };\n'
        ),
        "pi/src/publish_files.mjs": "export const VERSION = 1;\n",
        "plugins/claude-code/mcp/server.mjs": mcp_server,
        "plugins/claude-code/mcp/daemon.mjs": "export const D = 1;\n",
        "plugins/claude-code/mcp/publish_files.mjs": "export const VERSION = 1;\n",
        "plugins/antigravity/mcp/server.mjs": mcp_server,
        "plugins/antigravity/mcp/daemon.mjs": "export const D = 1;\n",
        "plugins/antigravity/mcp/publish_files.mjs": "export const VERSION = 1;\n",
        "plugins/codex/mcp/server.mjs": mcp_server,
        "plugins/codex/mcp/daemon.mjs": "export const D = 1;\n",
        "plugins/codex/mcp/publish_files.mjs": "export const VERSION = 1;\n",
        "skill/postbox/SKILL.md": skill_text,
        "plugins/antigravity/skills/postbox/SKILL.md": skill_text,
        "README.md": (
            "# Postbox\n\n"
            "Provides 2 Pi tools and 2 MCP tools.\n"
            "Three closed scopes: `human`, `agent`, `relay`.\n\n"
            "- [Docs](docs/README.md)\n"
            "- [API](docs/API.md)\n"
            "- [Architecture](docs/ARCHITECTURE.md)\n"
            "- [Plugins](plugins/README.md)\n"
            "- [Pi](pi/README.md)\n"
            "- [Skill](skill/README.md)\n"
            "- [Crates](crates/README.md)\n"
        ),
        "docs/README.md": (
            "# Docs\n\n## Guides\n\n"
            "- [Home](../README.md)\n"
            "- [API](API.md)\n"
            "- [Architecture](ARCHITECTURE.md)\n\n"
            "## Folders\n\n"
            "- [Crates](../crates/README.md)\n"
        ),
        "docs/API.md": (
            "# API Reference\n\n"
            "## Scopes\n\n"
            "Three scopes: `human`, `agent`, `relay`.\n\n"
            "## Endpoints\n\n"
            "- `GET /api/ping`\n"
            "- `POST /api/ping`\n\n"
            "### `POST /api/federation/forward`\n\n"
            "Requires `human` or `relay` scope.\n\n"
            "See [Home](../README.md).\n"
        ),
        "docs/ARCHITECTURE.md": (
            "# Architecture\n\n"
            "Three closed scopes: `human`, `agent`, `relay`.\n\n"
            "```sh\n"
            "cargo test -p postbox-server --test integration ping\n"
            "```\n\n"
            "See [API](API.md#endpoints).\n"
        ),
        "crates/README.md": "# Crates\n\n## List\n\n`crates/postbox-server/src/lib.rs`\n\n## Links\n\n[Home](../README.md)\n",
        "pi/README.md": "# Pi\n\n## Tools\n\nProvides 2 Pi tools.\n\n## Links\n\n[Home](../README.md)\n",
        "skill/README.md": "# Skill\n\n## Files\n\n[SKILL](postbox/SKILL.md)\n\n## Links\n\n[Home](../README.md)\n",
        "plugins/README.md": (
            "# Plugins\n\n## List\n\n"
            "- [Claude](claude-code/README.md)\n"
            "- [Antigravity](antigravity/README.md)\n"
            "- [Codex](codex/README.md)\n\n"
            "## Links\n\n[Home](../README.md)\n"
        ),
        "plugins/claude-code/README.md": "# Claude\n\n## Tools\n\nExposes 2 MCP tools.\n\n## Links\n\n[Plugins](../README.md)\n",
        "plugins/antigravity/README.md": (
            "# Antigravity\n\n## Files\n\n"
            "[Skill](skills/postbox/SKILL.md)\n\n"
            "## Links\n\n[Plugins](../README.md)\n"
        ),
        "plugins/codex/README.md": "# Codex\n\n## Tools\n\nExposes 2 MCP tools.\n\n## Links\n\n[Plugins](../README.md)\n",
    }


def run_findings(files: dict[str, str]) -> list[gate.Finding]:
    with tempfile.TemporaryDirectory() as tmp:
        root = Path(tmp)
        write_tree(root, files)
        repo = gate.Repo(root)
        edges = repo.edges()
        return gate.all_findings(repo, edges)


class TestCheckDocsGuide(unittest.TestCase):
    def test_live_repository_passes_strict(self) -> None:
        with tempfile.TemporaryDirectory() as tmp:
            graph_path = Path(tmp) / "graph.json"
            code = gate.main(["--root", str(REPO_ROOT), "--strict", "--graph", str(graph_path)])
            self.assertEqual(code, 0)
            data = json.loads(graph_path.read_text(encoding="utf-8"))
            self.assertEqual(data["summary"]["orphans_from_root_readme"], [])
            self.assertEqual(data["summary"]["findings_by_rule"], {})

    def test_minimal_clean_tree_has_zero_findings(self) -> None:
        self.assertEqual(run_findings(minimal_clean_tree()), [])

    def test_detects_broken_link_target(self) -> None:
        tree = minimal_clean_tree()
        tree["docs/API.md"] += "\nSee [Missing](NONEXISTENT.md).\n"
        rules = {f.rule for f in run_findings(tree)}
        self.assertIn("link-target", rules)

    def test_detects_broken_heading_anchor(self) -> None:
        tree = minimal_clean_tree()
        tree["docs/ARCHITECTURE.md"] = tree["docs/ARCHITECTURE.md"].replace("#endpoints", "#missing-anchor")
        rules = {f.rule for f in run_findings(tree)}
        self.assertIn("link-anchor", rules)

    def test_detects_truncation_marker(self) -> None:
        tree = minimal_clean_tree()
        tree["docs/API.md"] += "\n[Showing lines 1-840 of 1110 (50.0KB limit). Use offset=841 to continue.]\n"
        rules = {f.rule for f in run_findings(tree)}
        self.assertIn("truncation-marker", rules)

    def test_detects_scope_mismatch(self) -> None:
        tree = minimal_clean_tree()
        tree["docs/ARCHITECTURE.md"] = (
            "# Architecture\n\nTwo closed scopes: `human`, `agent`.\n\nSee [API](API.md#endpoints).\n"
        )
        findings = [f for f in run_findings(tree) if f.rule == "scope-parity"]
        details = {f.detail for f in findings}
        self.assertIn("relay", details)
        self.assertIn("count:2", details)

    def test_detects_version_drift(self) -> None:
        tree = minimal_clean_tree()
        tree["package.json"] = json.dumps({"name": "postbox-pi", "version": "0.3.0"}) + "\n"
        rules = {f.rule for f in run_findings(tree)}
        self.assertIn("version-parity", rules)

    def test_detects_orphan_doc(self) -> None:
        tree = minimal_clean_tree()
        tree["docs/ORPHAN.md"] = "# Orphan\n\nSee [API](API.md).\n"
        findings = [f for f in run_findings(tree) if f.rule == "reach-orphan"]
        self.assertEqual([f.path for f in findings], ["docs/ORPHAN.md"])

    def test_detects_skill_desync(self) -> None:
        tree = minimal_clean_tree()
        tree["plugins/antigravity/skills/postbox/SKILL.md"] += "\nExtra diverged line.\n"
        rules = {f.rule for f in run_findings(tree)}
        self.assertIn("skill-sync", rules)

    def test_detects_mcp_desync(self) -> None:
        tree = minimal_clean_tree()
        tree["plugins/codex/mcp/server.mjs"] += "\n// drift\n"
        rules = {f.rule for f in run_findings(tree)}
        self.assertIn("mcp-sync", rules)

    def test_detects_bad_cargo_test_target(self) -> None:
        tree = minimal_clean_tree()
        tree["docs/ARCHITECTURE.md"] = tree["docs/ARCHITECTURE.md"].replace("--test integration", "--test bogus_target")
        rules = {f.rule for f in run_findings(tree)}
        self.assertIn("ref-cargo-test", rules)

    def test_detects_tool_count_drift(self) -> None:
        tree = minimal_clean_tree()
        tree["plugins/claude-code/README.md"] = "# Claude\n\n## Tools\n\nExposes 9 MCP tools.\n\n## Links\n\n[Plugins](../README.md)\n"
        rules = {f.rule for f in run_findings(tree)}
        self.assertIn("tool-count", rules)

    def test_detects_undocumented_api_route(self) -> None:
        tree = minimal_clean_tree()
        tree["crates/postbox-server/src/lib.rs"] = (
            'Router::new().route("/api/ping", get(ping).post(pong)).route("/api/secret-route", get(secret))\n'
        )
        rules = {f.rule for f in run_findings(tree)}
        self.assertIn("api-undocumented", rules)

    def test_detects_prose_dash_and_privacy_leak(self) -> None:
        tree = minimal_clean_tree()
        tree["docs/API.md"] += "\nNote \u2014 stored at /home/alice/secrets.\n"
        rules = {f.rule for f in run_findings(tree)}
        self.assertIn("prose-dash", rules)
        self.assertIn("privacy-leak", rules)

    def test_detects_duplicate_paragraph_outside_skill_pair(self) -> None:
        tree = minimal_clean_tree()
        repeated = (
            "This shared operational workflow paragraph has more than twenty distinct words so the "
            "four word shingle duplicate detector catches verbatim copies across independent markdown files."
        )
        tree["plugins/claude-code/README.md"] += f"\n{repeated}\n"
        tree["plugins/codex/README.md"] += f"\n{repeated}\n"
        rules = {f.rule for f in run_findings(tree)}
        self.assertIn("dup-paragraph", rules)

    def test_detects_missing_folder_guide(self) -> None:
        tree = minimal_clean_tree()
        tree["deploy/Dockerfile"] = "FROM scratch\n"
        rules = {f.rule for f in run_findings(tree)}
        self.assertIn("guide-missing", rules)

    def test_detects_missing_ref_path_and_slang(self) -> None:
        tree = minimal_clean_tree()
        tree["docs/API.md"] += "\nSee `crates/postbox-server/src/nonexistent.rs` for blazing speed.\n"
        rules = {f.rule for f in run_findings(tree)}
        self.assertIn("ref-path", rules)
        self.assertIn("prose-slang", rules)

    def test_detects_reach_far_dead_end_and_unlinked(self) -> None:
        tree = minimal_clean_tree()
        tree["docs/API.md"] += "\n- [Hop2](H2.md)\n"
        tree["docs/H2.md"] = "# Hop 2\n\n- [Hop3](H3.md)\n"
        tree["docs/H3.md"] = "# Hop 3\n\n- [Hop4](H4.md)\n"
        tree["docs/H4.md"] = "# Hop 4\n\nMentions `docs/API.md` without linking it.\n"
        rules = {f.rule for f in run_findings(tree)}
        self.assertIn("reach-far", rules)
        self.assertIn("nav-dead-end", rules)
        self.assertIn("nav-unlinked", rules)

    def test_detects_size_budget_overflow(self) -> None:
        tree = minimal_clean_tree()
        filler = " ".join(f"word{i}" for i in range(750))
        tree["crates/README.md"] += f"\n{filler}\n"
        rules = {f.rule for f in run_findings(tree)}
        self.assertIn("size-budget", rules)

    def test_strict_rejects_hard_rule_in_baseline(self) -> None:
        with tempfile.TemporaryDirectory() as tmp:
            root = Path(tmp) / "repo"
            write_tree(root, minimal_clean_tree())
            baseline = Path(tmp) / "baseline.tsv"
            baseline.write_text("link-target\tdocs/API.md\tx\t1\n", encoding="utf-8")
            code = gate.main(["--root", str(root), "--baseline", str(baseline), "--strict"])
            self.assertEqual(code, 1)

    def test_fails_closed_when_federation_forward_section_missing(self) -> None:
        tree = minimal_clean_tree()
        tree["docs/API.md"] = (
            "# API Reference\n\n"
            "## Scopes\n\n"
            "Three scopes: `human`, `agent`, `relay`.\n\n"
            "## Endpoints\n\n"
            "- `GET /api/ping`\n"
            "- `POST /api/ping`\n"
            "- `POST /api/federation/forward`\n\n"
            "See [Home](../README.md).\n"
        )
        findings = [f for f in run_findings(tree) if f.rule == "scope-parity"]
        self.assertIn("forward:missing", {f.detail for f in findings})

    def test_anchors_server_version_to_server_info_and_fails_closed(self) -> None:
        tree = minimal_clean_tree()
        bad_server = (
            'const OTHER = { version: "0.5.0" };\n'
            'const SERVER_INFO = Object.freeze({ name: "postbox", version: "0.4.0" });\n'
            "export const TOOL_DEFINITIONS = Object.freeze([\n"
            '  { name: "postbox_status" },\n'
            '  { name: "postbox_watch" },\n'
            "]);\n"
        )
        for plugin in ("claude-code", "antigravity", "codex"):
            tree[f"plugins/{plugin}/mcp/server.mjs"] = bad_server
        findings = [f for f in run_findings(tree) if f.rule == "version-parity"]
        self.assertIn("server=0.4.0", {f.detail for f in findings})

        missing_info = bad_server.replace("SERVER_INFO", "OTHER_INFO")
        for plugin in ("claude-code", "antigravity", "codex"):
            tree[f"plugins/{plugin}/mcp/server.mjs"] = missing_info
        findings = [f for f in run_findings(tree) if f.rule == "version-parity"]
        self.assertIn("server=missing", {f.detail for f in findings})

    def test_detects_pi_tool_count_drift_in_any_doc(self) -> None:
        tree = minimal_clean_tree()
        tree["docs/API.md"] += "\nThe Pi package ships 14 Pi tools.\n"
        findings = [f for f in run_findings(tree) if f.rule == "tool-count"]
        self.assertIn("pi:14", {f.detail for f in findings})

    def test_detects_ghost_api_route_in_api_md(self) -> None:
        tree = minimal_clean_tree()
        tree["docs/API.md"] += "\n- `POST /api/threads/{id}/pin`\n"
        findings = [f for f in run_findings(tree) if f.rule == "api-ghost"]
        self.assertIn("POST /api/threads/{id}/pin", {f.detail for f in findings})


if __name__ == "__main__":
    unittest.main()
