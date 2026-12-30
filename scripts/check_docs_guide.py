#!/usr/bin/env python3
"""Keep Postbox documentation accurate and navigable against live repository truth.

Usage:
    python3 -I scripts/check_docs_guide.py                    check against baseline (exit 1 on new findings)
    python3 -I scripts/check_docs_guide.py --no-baseline      show every finding and exit 1 if any exist
    python3 -I scripts/check_docs_guide.py --tighten          lower the baseline to current findings
    python3 -I scripts/check_docs_guide.py --strict           fail on stale baseline rows as well
    python3 -I scripts/check_docs_guide.py --graph FILE       write the Markdown link graph as JSON

Standard library only. Reads no network and runs no build.
All 22 core rules are HARD rules and take zero baseline rows.
"""
from __future__ import annotations

import argparse
import fnmatch
import html
import ipaddress
import json
import os
import re
import subprocess
import sys
import tempfile
from collections import Counter, defaultdict, deque
from dataclasses import dataclass, field
from pathlib import Path

HERE = Path(__file__).resolve().parent
DEFAULT_BASELINE = HERE / "docs_guide_baseline.tsv"
MAX_HOPS = 3

OWN_REPO = re.compile(
    r"^https://(?:www\.)?github\.com/jaedync/postbox/(?:blob|tree)/main/([^?#]*)(?:\?[^#]*)?(#.*)?$",
    re.I,
)

HARD = frozenset({
    "link-target",
    "link-anchor",
    "ref-path",
    "ref-cargo-test",
    "version-parity",
    "tool-count",
    "scope-parity",
    "skill-sync",
    "mcp-sync",
    "truncation-marker",
    "prose-dash",
    "prose-slang",
    "privacy-leak",
    "reach-orphan",
    "reach-far",
    "nav-dead-end",
    "nav-unlinked",
    "guide-missing",
    "api-undocumented",
    "api-ghost",
    "dup-paragraph",
    "size-budget",
})

REQUIRED_GUIDE_TOP_DIRS = (
    "adapters",
    "crates",
    "deploy",
    "docs",
    "formal",
    "lint",
    "pi",
    "plugins",
    "scripts",
    "skill",
    "web",
)
REQUIRED_GUIDE_NESTED_PARENTS = ("adapters", "formal", "lint", "plugins")

SKILL_PAIR = ("skill/postbox/SKILL.md", "plugins/antigravity/skills/postbox/SKILL.md")
MCP_SYNC_FILES = ("server.mjs", "daemon.mjs", "publish_files.mjs")
MCP_SYNC_PLUGINS = ("antigravity", "codex")

SLANG = (
    "awesome",
    "beast",
    "benchmaxx",
    "benchmaxxed",
    "blazing",
    "crazy",
    "game changer",
    "game-changer",
    "game-changing",
    "god mode",
    "insane",
    "insanely",
    "killer",
    "lightning-fast",
    "nuke",
    "screaming",
    "turbo",
    "yolo",
)
SLANG_RE = re.compile(r"(?<![\w-])(" + "|".join(map(re.escape, SLANG)) + r")(?![\w])", re.I)

TRUNCATION_RES = (
    re.compile(r"\[Showing lines \d+-\d+ of \d+", re.I),
    re.compile(r"\bUse offset=\d+ to continue\b", re.I),
    re.compile(r"<truncated \d+ of \d+ bytes", re.I),
)

LOCAL_PATH_RE = re.compile(
    r"(?<![A-Za-z0-9_.-])(?:/home/[a-zA-Z0-9._-]+/|/Users/[a-zA-Z0-9._-]+/|[A-Z]:\\Users\\[a-zA-Z0-9._-]+\\)"
)
IPV4_RE = re.compile(r"(?<![\d.])(\d{1,3}(?:\.\d{1,3}){3})(?:/(\d{1,2}))?(?![\d.])")
SECRET_TOKEN_RES = (
    re.compile(r"\bpbx_[0-9a-f]{24,}\b"),
    re.compile(r"\bgh[pousr]_[A-Za-z0-9]{20,}\b"),
    re.compile(r"\bAKIA[0-9A-Z]{16}\b"),
    re.compile(r"-----BEGIN (?:RSA |EC |OPENSSH )?PRIVATE KEY-----"),
)
PRIVATE_TAILNET_RE = re.compile(r"\b[a-z0-9-]+\.tail[0-9a-f]{4,}\.ts\.net\b", re.I)

BUDGET = {"root": 1200, "guide": 700, "user": 1800, "reference": 4000}
REFERENCE_DOCS = (
    "docs/API.md",
    "formal/*/README.md",
    "THIRD_PARTY_NOTICES.md",
    "skill/postbox/SKILL.md",
    "plugins/antigravity/skills/postbox/SKILL.md",
)
USER_DOCS = (
    "docs/README.md",
    "docs/QUICKSTART.md",
    "docs/DEPLOYMENT.md",
    "docs/HARNESSES.md",
    "docs/CLAUDE_CODE.md",
    "docs/ARCHITECTURE.md",
    "docs/MIGRATION.md",
    "docs/POST_LINKS.md",
    "docs/PROFILE_PHOTOS.md",
    "docs/SESSION_HISTORY.md",
    "docs/WEB_PUSH.md",
    "AGENTS.md",
)

NUMBER_WORDS = {
    "zero": 0,
    "one": 1,
    "two": 2,
    "three": 3,
    "four": 4,
    "five": 5,
    "six": 6,
    "seven": 7,
    "eight": 8,
    "nine": 9,
    "ten": 10,
    "eleven": 11,
    "twelve": 12,
    "thirteen": 13,
    "fourteen": 14,
    "fifteen": 15,
    "sixteen": 16,
    "seventeen": 17,
    "eighteen": 18,
    "nineteen": 19,
    "twenty": 20,
}
NUM_TOKEN = r"(\d+|" + "|".join(NUMBER_WORDS) + r")"

FENCE = re.compile(r"^ {0,3}(`{3,}|~{3,})")
ATX = re.compile(r"^ {0,3}(#{1,6})[ \t]+(.*?)(?:[ \t]+#+)?[ \t]*$")
INLINE_LINK = re.compile(r"\]\(\s*<?([^)\s<>]+)>?(?:\s+(?:\"[^\"]*\"|'[^']*'))?\s*\)")
REF_DEF = re.compile(r"^ {0,3}\[([^\]]+)\]:\s*<?(\S+?)>?(?:\s+[\"'(].*)?$", re.M)
HTML_LINK = re.compile(r"\b(?:href|src|srcset)=\"([^\"\s]+)\"")
HTML_ID = re.compile(r"<a\s[^>]*?\b(?:id|name)=\"([^\"]+)\"", re.I)
SCHEME = re.compile(r"^[A-Za-z][A-Za-z0-9+.-]*:|^//")
CODE_SPAN = re.compile(r"(?<!`)(`+)(?!`)(.+?)(?<!`)\1(?!`)", re.S)
COMMENT = re.compile(r"<!--.*?-->", re.S)
WORD = re.compile(r"[A-Za-z0-9]")
SHELL_INFO = ("sh", "bash", "console", "shell", "")
PATH_TOKEN = re.compile(r"^[A-Za-z0-9_.-]+(?:/[A-Za-z0-9_.*{},+-]+)+/?$")
CARGO_TEST_RE = re.compile(r"\bcargo\s+test\b([^|;&\n]+)")


@dataclass(frozen=True)
class Finding:
    rule: str
    path: str
    line: int
    detail: str
    message: str
    count: int = 1


@dataclass
class Doc:
    path: str
    raw: str
    text: str = ""
    prose: str = ""
    fences: list = field(default_factory=list)
    headings: list = field(default_factory=list)
    anchors: set = field(default_factory=set)
    links: list = field(default_factory=list)
    spans: list = field(default_factory=list)

    def line_at(self, offset: int) -> int:
        return self.raw.count("\n", 0, offset) + 1


def atomic_write_text(path: Path, content: str) -> None:
    path.parent.mkdir(parents=True, exist_ok=True)
    fd, tmp_name = tempfile.mkstemp(prefix=".tmp-", dir=str(path.parent))
    try:
        with os.fdopen(fd, "w", encoding="utf-8") as handle:
            handle.write(content)
        os.replace(tmp_name, path)
    except Exception:
        if os.path.exists(tmp_name):
            os.unlink(tmp_name)
        raise


def match_any(path: str, patterns: tuple[str, ...]) -> bool:
    return any(fnmatch.fnmatch(path, pat) for pat in patterns)


def blank(text: str) -> str:
    return re.sub(r"[^\n]", " ", text)


def parse_number(token: str) -> int:
    low = token.lower()
    return int(low) if low.isdigit() else NUMBER_WORDS[low]


def heading_text(source: str) -> str:
    kept: list[str] = []

    def hold(match: re.Match[str]) -> str:
        raw_code = match.group(2)
        kept.append(re.sub(r"\s+", " ", raw_code.strip() if raw_code.strip() else raw_code))
        return f"\x00{len(kept) - 1}\x00"

    text = CODE_SPAN.sub(hold, source)
    text = re.sub(r"!\[[^\]]*\]\([^)]*\)", "", text)
    text = re.sub(r"\[([^\]]*)\]\([^)]*\)", r"\1", text)
    text = re.sub(r"\[([^\]]*)\]\[[^\]]*\]", r"\1", text)
    text = re.sub(r"<[^>]+>", "", text)
    text = re.sub(r"\\([!-/:-@\[-\`{-~])", r"\1", text)
    text = re.sub(r"(\*{1,3}|~~)(?=\S)(.+?)(?<=\S)\1", r"\2", text)
    text = re.sub(r"(?<![\w])(_{1,3})(?=\S)(.+?)(?<=\S)\1(?![\w])", r"\2", text)
    text = html.unescape(text)
    return re.sub(r"\x00(\d+)\x00", lambda m: kept[int(m.group(1))], text).strip()


def slugify(title: str, seen: Counter[str]) -> str:
    base = re.sub(r"[^\w\- ]", "", title.lower()).replace(" ", "-")
    count = seen[base]
    seen[base] += 1
    return f"{base}-{count}" if count else base


def parse_doc(path: str, raw: str) -> Doc:
    doc = Doc(path, raw)
    out: list[str] = []
    fence: str | None = None
    body: list[str] = []
    start = 0
    info = ""
    front = re.match(r"---\n.*?\n---[ \t]*(?=\n|$)", raw, re.S)
    front_lines = front.group().count("\n") + 1 if front else 0

    for lineno, line in enumerate(raw.split("\n"), 1):
        match = FENCE.match(line)
        if front and lineno <= front_lines:
            out.append(blank(line))
        elif fence is None and match and not (match.group(1)[0] == "`" and "`" in line[match.end():]):
            fence, body, start, info = match.group(1), [], lineno, line[match.end():].strip()
            out.append(blank(line))
        elif fence is not None:
            if (
                match
                and match.group(1)[0] == fence[0]
                and len(match.group(1)) >= len(fence)
                and not line[match.end():].strip()
            ):
                doc.fences.append((start, info, body))
                fence = None
            else:
                body.append(line)
            out.append(blank(line))
        else:
            out.append(line)

    doc.prose = COMMENT.sub(lambda m: blank(m.group()), "\n".join(out))

    def capture_span(match: re.Match[str]) -> str:
        if re.search(r"\n\s*\n", match.group()):
            return match.group()
        doc.spans.append((doc.line_at(match.start()), re.sub(r"\s+", " ", match.group(2)).strip()))
        return blank(match.group())

    doc.text = CODE_SPAN.sub(capture_span, doc.prose)

    seen: Counter[str] = Counter()
    lines = doc.prose.split("\n")
    for idx, line in enumerate(lines):
        atx = ATX.match(line)
        title, level = (heading_text(atx.group(2)), len(atx.group(1))) if atx else (None, 0)
        if (
            not atx
            and idx
            and re.match(r"^ {0,3}(=+|-{2,})\s*$", line)
            and lines[idx - 1].strip()
            and not re.match(r"^\s*([-*>|#]|\d+\.)", lines[idx - 1])
        ):
            title, level = heading_text(lines[idx - 1].strip()), 1 if "=" in line else 2
        if title is not None:
            slug = slugify(title, seen)
            doc.headings.append((idx + 1, level, title, slug))
            doc.anchors.add(slug)

    doc.anchors.update(HTML_ID.findall(doc.text))
    for pattern, group in ((INLINE_LINK, 1), (REF_DEF, 2), (HTML_LINK, 1)):
        for match in pattern.finditer(doc.text):
            raw_targets = match.group(group).split(",") if "srcset" in match.group() else [match.group(group)]
            for target in raw_targets:
                cleaned = target.strip().split(" ")[0]
                if cleaned:
                    doc.links.append((doc.line_at(match.start(group)), cleaned))
    doc.links.sort()
    return doc


def paragraphs(doc: Doc):
    buf: list[str] = []
    start = 0
    for lineno, line in enumerate(doc.prose.split("\n") + [""], 1):
        plain = re.sub(r"<[^>]+>", "", line).strip()
        is_block = not plain or plain.startswith(("|", "#"))
        is_item = re.match(r"^\s*([-*+]|\d+\.)\s+", line)
        if (is_block or is_item) and buf:
            yield start, " ".join(buf)
            buf = []
        if not is_block:
            start = start if buf else lineno
            cleaned = re.sub(r"^\s*([-*+]|\d+\.)\s+", "", re.sub(r"<[^>]+>", "", line)).strip()
            buf.append(cleaned)


def word_count(doc: Doc) -> int:
    text = " ".join(re.sub(r"\]\([^)]*\)", "]", para) for _, para in paragraphs(doc))
    return sum(1 for token in text.split() if WORD.search(token))


def commands(doc: Doc):
    for start, info, body in doc.fences:
        lang = (info.split() or [""])[0].lower()
        if lang not in SHELL_INFO:
            continue
        pending = ""
        first = 0
        for lineno, line in enumerate(body, start + 1):
            stripped = line.strip()
            pending, first = (pending + " " + stripped, first) if pending else (stripped, lineno)
            if pending.endswith("\\"):
                pending = pending[:-1]
                continue
            yield first, re.sub(r"(^|\s)#.*$", "", pending)
            pending = ""
        if pending:
            yield first, re.sub(r"(^|\s)#.*$", "", pending)
    yield from doc.spans


class Repo:
    def __init__(self, root: Path):
        self.root = root
        self._text_cache: dict[str, str] = {}
        self.is_git = (root / ".git").exists()
        names: list[str] = []
        if self.is_git:
            proc = subprocess.run(
                ["git", "-C", str(root), "ls-files", "-z"],
                capture_output=True,
                check=False,
            )
            if proc.returncode == 0:
                names = proc.stdout.decode("utf-8", "surrogateescape").split("\x00")
        tracked = {n for n in names if n and (root / n).is_file()}
        if tracked:
            self.files = tracked
        else:
            self.files = {
                p.relative_to(root).as_posix()
                for p in root.rglob("*")
                if p.is_file() and ".git" not in p.parts
            }
        self.dirs = {"/".join(n.split("/")[:i]) for n in self.files for i in range(1, n.count("/") + 1)}
        self.docs = {
            n: parse_doc(n, self.read(n))
            for n in sorted(self.files)
            if n.endswith(".md") and not self.vendored(n)
        }

    @staticmethod
    def vendored(name: str) -> bool:
        return name.startswith("web/viewer/dist/") or name.startswith("third_party/")

    def read(self, name: str) -> str:
        cached = self._text_cache.get(name)
        if cached is not None:
            return cached
        text = (self.root / name).read_text(encoding="utf-8", errors="replace")
        self._text_cache[name] = text
        return text

    def read_bytes(self, name: str) -> bytes:
        return (self.root / name).read_bytes()

    def ignored(self, path: str) -> bool:
        if not self.is_git:
            return path.startswith("target/") or path == "target"
        clean = path.rstrip("/")
        proc = subprocess.run(
            ["git", "-C", str(self.root), "check-ignore", clean, clean + "/"],
            capture_output=True,
            check=False,
        )
        return proc.returncode == 0

    def resolve(self, source: str, target: str) -> tuple[str | None, str]:
        own = OWN_REPO.match(target)
        if own:
            return html.unescape(own.group(1)).rstrip("/") or ".", (own.group(2) or "")[1:]
        if SCHEME.match(target):
            return None, ""
        path, _, fragment = html.unescape(target).partition("#")
        path = path.partition("?")[0]
        if not path:
            return source, fragment
        base = "" if path.startswith("/") else os.path.dirname(source)
        norm = os.path.normpath(os.path.join(base, path.lstrip("/"))).replace(os.sep, "/")
        return norm, fragment

    def as_doc(self, path: str) -> str | None:
        if path in self.docs:
            return path
        readme = "README.md" if path == "." else f"{path}/README.md"
        return readme if readme in self.docs else None

    def edges(self) -> list[dict]:
        result = []
        for doc in self.docs.values():
            for line, target in doc.links:
                path, fragment = self.resolve(doc.path, target)
                if path is not None:
                    result.append({
                        "from": doc.path,
                        "line": line,
                        "target": target,
                        "path": path,
                        "fragment": fragment,
                        "exists": path in self.files or path in self.dirs or path == ".",
                        "to": self.as_doc(path),
                    })
        return result


def distances(edges: list[dict], start: str) -> dict[str, int]:
    graph: dict[str, set[str]] = defaultdict(set)
    for edge in edges:
        if edge["to"]:
            graph[edge["from"]].add(edge["to"])
    dist = {start: 0}
    queue = deque([start])
    while queue:
        here = queue.popleft()
        for nxt in sorted(graph[here]):
            if nxt not in dist:
                dist[nxt] = dist[here] + 1
                queue.append(nxt)
    return dist


# --- Ground-truth extractors --------------------------------------------------

def extract_workspace_version(repo: Repo) -> str | None:
    if "Cargo.toml" not in repo.files:
        return None
    text = repo.read("Cargo.toml")
    sec = re.search(r"\[workspace\.package\]([\s\S]*?)(?:\n\[|\Z)", text)
    if not sec:
        return None
    match = re.search(r'^\s*version\s*=\s*"([^"]+)"', sec.group(1), re.M)
    return match.group(1) if match else None


def extract_token_scopes(repo: Repo) -> list[str]:
    src = "crates/postbox-server/src/federation/types.rs"
    if src not in repo.files:
        return []
    text = repo.read(src)
    block = re.search(r"pub\s+enum\s+TokenScope\s*\{([^}]+)\}", text)
    if not block:
        return []
    variants = re.findall(r"^\s*([A-Z][A-Za-z0-9]*)\s*,", block.group(1), re.M)
    return [re.sub(r"(?<!^)([A-Z])", r"_\1", v).lower() for v in variants]


def extract_mcp_tools(repo: Repo) -> list[str]:
    src = "plugins/claude-code/mcp/server.mjs"
    if src not in repo.files:
        return []
    text = repo.read(src)
    match = re.search(r"export const TOOL_DEFINITIONS\s*=\s*Object\.freeze\(\[([\s\S]*?)\n\]\);", text)
    segment = match.group(1) if match else text
    return re.findall(r'\bname:\s*"(postbox_[a-z0-9_]+)"', segment)


def extract_pi_tools(repo: Repo) -> list[str]:
    src = "pi/src/tools.mjs"
    if src not in repo.files:
        return []
    return re.findall(r'^const [A-Z]+_TOOL = \{\n\s*name: "([a-z0-9_]+)"', repo.read(src), re.M)


def extract_api_routes(repo: Repo) -> set[tuple[str, str]]:
    consts: dict[str, str] = {}
    server_files = sorted(f for f in repo.files if f.startswith("crates/postbox-server/src/") and f.endswith(".rs"))
    for path in server_files:
        text = repo.read(path)
        for match in re.finditer(
            r'(?:pub(?:\([^)]*\))?\s+)?const\s+([A-Z0-9_]+)\s*:\s*&str\s*=\s*"([^"]+)"',
            text,
        ):
            consts[match.group(1)] = match.group(2)

    routes: set[tuple[str, str]] = set()
    for path in server_files:
        text = repo.read(path)
        pos = 0
        while True:
            idx = text.find(".route(", pos)
            if idx == -1:
                break
            depth = 0
            end = idx + 6
            while end < len(text):
                if text[end] == "(":
                    depth += 1
                elif text[end] == ")":
                    depth -= 1
                    if depth == 0:
                        break
                end += 1
            call = " ".join(text[idx + 7 : end].split())
            first, _, rest = call.partition(",")
            first = first.strip()
            if first.startswith('"') and first.endswith('"'):
                route_path = first[1:-1]
            else:
                route_path = consts.get(first.split("::")[-1], first)
            if route_path.startswith("/api/"):
                for method in re.findall(r"\b(get|post|put|delete|patch)\s*\(", rest):
                    routes.add((method.upper(), route_path))
            pos = end + 1
    return routes


def cargo_test_targets(repo: Repo, pkg: str) -> set[str]:
    targets: set[str] = set()
    prefix = f"crates/{pkg}/tests/"
    for fpath in repo.files:
        if not fpath.startswith(prefix):
            continue
        rel = fpath[len(prefix):]
        parts = rel.split("/")
        if len(parts) == 1 and rel.endswith(".rs"):
            targets.add(rel[:-3])
        elif len(parts) == 2 and parts[1] == "main.rs":
            targets.add(parts[0])
    cargo_toml = f"crates/{pkg}/Cargo.toml"
    if cargo_toml in repo.files:
        for block in re.finditer(r"\[\[test\]\]([\s\S]*?)(?:\n\[|\Z)", repo.read(cargo_toml)):
            match = re.search(r'^\s*name\s*=\s*"([^"]+)"', block.group(1), re.M)
            if match:
                targets.add(match.group(1))
    return targets


# --- Rules --------------------------------------------------------------------

def check_links(repo: Repo, edges: list[dict]):
    for edge in edges:
        if not edge["exists"]:
            yield Finding(
                "link-target",
                edge["from"],
                edge["line"],
                edge["target"],
                f"no tracked file or folder {edge['path']}",
            )
        elif (
            edge["fragment"]
            and edge["to"]
            and not re.fullmatch(r"L\d+(C\d+)?(-L\d+(C\d+)?)?", edge["fragment"])
        ):
            anchor = edge["fragment"].removeprefix("user-content-")
            if anchor not in repo.docs[edge["to"]].anchors:
                yield Finding(
                    "link-anchor",
                    edge["from"],
                    edge["line"],
                    edge["target"],
                    f"{edge['to']} has no heading with anchor #{edge['fragment']}",
                )


def check_navigation(repo: Repo, edges: list[dict]):
    if "README.md" not in repo.docs:
        return
    dist = distances(edges, "README.md")
    out: dict[str, set[str]] = defaultdict(set)
    for edge in edges:
        if edge["to"] and edge["to"] != edge["from"]:
            out[edge["from"]].add(edge["to"])

    for path in repo.docs:
        if path not in dist:
            yield Finding("reach-orphan", path, 1, "", "no link path from README.md reaches this file")
        elif dist[path] > MAX_HOPS:
            yield Finding("reach-far", path, 1, "", f"{dist[path]} clicks from README.md, limit {MAX_HOPS}")
        if path != "README.md" and not out[path]:
            yield Finding("nav-dead-end", path, 1, "", "links to no other tracked Markdown document")


def check_mentions(repo: Repo, edges: list[dict]):
    linked: dict[str, set[str]] = defaultdict(set)
    for edge in edges:
        if edge["to"]:
            linked[edge["from"]].add(edge["to"])
    for path, doc in repo.docs.items():
        plain = [
            (doc.line_at(m.start()), m.group())
            for m in re.finditer(r"(?<![\w/(\[.-])(?:[\w.-]+/)*[\w.-]+\.md\b", doc.text)
        ]
        seen_targets: set[str] = set()
        for line, token in [*doc.spans, *plain]:
            if not re.fullmatch(r"[\w./-]+\.md", token) or token.startswith("http"):
                continue
            target = token if token in repo.docs else repo.resolve(path, token)[0]
            if (
                target in repo.docs
                and target != path
                and target not in linked[path]
                and target not in seen_targets
            ):
                seen_targets.add(target)
                yield Finding(
                    "nav-unlinked",
                    path,
                    line,
                    target,
                    f"names {token} without linking to {target}",
                )


def check_guides(repo: Repo):
    for top in REQUIRED_GUIDE_TOP_DIRS:
        if top in repo.dirs and f"{top}/README.md" not in repo.docs:
            yield Finding("guide-missing", f"{top}/README.md", 1, top, f"top-level folder {top}/ needs a README.md guide")
    for parent in REQUIRED_GUIDE_NESTED_PARENTS:
        for folder in sorted(d for d in repo.dirs if os.path.dirname(d) == parent):
            if f"{folder}/README.md" not in repo.docs:
                yield Finding("guide-missing", f"{folder}/README.md", 1, folder, f"folder {folder}/ needs a README.md guide")


def missing_path(repo: Repo, token: str) -> str | None:
    clean = token.rstrip("/")
    options = [clean]
    brace = re.search(r"\{([^{}]*)\}", clean)
    if brace:
        options = [clean[: brace.start()] + part + clean[brace.end() :] for part in brace.group(1).split(",")]
    for option in options:
        if option in repo.files or option in repo.dirs:
            continue
        if "*" in option and any(fnmatch.fnmatch(n, option) for n in (*repo.files, *repo.dirs)):
            continue
        return option
    return None


def check_references(repo: Repo):
    tops = {d for d in repo.dirs if "/" not in d and not d.startswith(".")}
    for path, doc in repo.docs.items():
        for line, token in doc.spans:
            cleaned = re.sub(r"(:\d+(?:-\d+)?(?:,\d+(?:-\d+)?)*|#L?\d+(?:-L?\d+)?)$", "", token)
            if not PATH_TOKEN.match(cleaned):
                continue
            first = cleaned.split("/")[0]
            if first not in tops:
                continue
            if missing_path(repo, cleaned) is None or repo.ignored(cleaned):
                continue
            below = os.path.dirname(path)
            if below and any(
                n == f"{below}/{cleaned.rstrip('/')}" for n in (*repo.files, *repo.dirs)
            ):
                continue
            yield Finding("ref-path", path, line, cleaned, f"no tracked file or folder {cleaned}")

        for line, cmd in commands(doc):
            for match in CARGO_TEST_RE.finditer(cmd):
                tail = match.group(1)
                pkg_match = re.search(r"(?:-p|--package)\s+([A-Za-z0-9_-]+)", tail)
                test_match = re.search(r"--test\s+([A-Za-z0-9_-]+)", tail)
                if not pkg_match or not test_match:
                    continue
                pkg = pkg_match.group(1)
                target = test_match.group(1)
                if f"crates/{pkg}/Cargo.toml" not in repo.files:
                    continue
                valid = cargo_test_targets(repo, pkg)
                if target not in valid:
                    avail = ", ".join(sorted(valid)) or "none"
                    yield Finding(
                        "ref-cargo-test",
                        path,
                        line,
                        f"{pkg}:{target}",
                        f"cargo test -p {pkg} --test {target}: target does not exist (available: {avail})",
                    )


def check_version_parity(repo: Repo):
    expected = extract_workspace_version(repo)
    if not expected:
        return

    json_checks = (
        ("package.json", ("version",)),
        ("pi/package.json", ("version",)),
        ("plugins/claude-code/.claude-plugin/plugin.json", ("version",)),
        ("plugins/antigravity/plugin.json", ("version",)),
    )
    for rel, keys in json_checks:
        if rel not in repo.files:
            continue
        data = json.loads(repo.read(rel))
        for key in keys:
            got = data.get(key)
            if got != expected:
                yield Finding(
                    "version-parity",
                    rel,
                    1,
                    f"{key}={got}",
                    f"{rel} has {key} {got!r}; Cargo.toml workspace version is {expected!r}",
                )

    mkt = ".claude-plugin/marketplace.json"
    if mkt in repo.files:
        data = json.loads(repo.read(mkt))
        meta_ver = data.get("metadata", {}).get("version")
        if meta_ver != expected:
            yield Finding(
                "version-parity",
                mkt,
                1,
                f"metadata.version={meta_ver}",
                f"{mkt} metadata.version is {meta_ver!r}; expected {expected!r}",
            )
        for idx, plugin in enumerate(data.get("plugins", [])):
            pver = plugin.get("version")
            if pver != expected:
                yield Finding(
                    "version-parity",
                    mkt,
                    1,
                    f"plugins[{idx}].version={pver}",
                    f"{mkt} plugins[{idx}].version is {pver!r}; expected {expected!r}",
                )

    srv = "plugins/claude-code/mcp/server.mjs"
    if srv in repo.files:
        srv_text = repo.read(srv)
        block = re.search(r"\bSERVER_INFO\s*=\s*(?:Object\.freeze\s*\(\s*)?\{([^}]*)\}", srv_text)
        match = re.search(r'\bversion:\s*"([0-9]+\.[0-9]+\.[0-9]+)"', block.group(1)) if block else None
        if not match:
            yield Finding(
                "version-parity",
                srv,
                1,
                "server=missing",
                f"{srv} is missing SERVER_INFO.version; expected {expected!r}",
            )
        elif match.group(1) != expected:
            yield Finding(
                "version-parity",
                srv,
                1,
                f"server={match.group(1)}",
                f"{srv} reports SERVER_INFO.version {match.group(1)!r}; expected {expected!r}",
            )


def check_sync_pairs(repo: Repo):
    a, b = SKILL_PAIR
    if a in repo.files and b in repo.files:
        if repo.read_bytes(a) != repo.read_bytes(b):
            yield Finding("skill-sync", b, 1, a, f"{b} differs from {a}")
    elif a in repo.files or b in repo.files:
        missing = b if a in repo.files else a
        yield Finding("skill-sync", missing, 1, "missing", f"paired skill file {missing} is missing")

    base_dir = "plugins/claude-code/mcp"
    for fname in MCP_SYNC_FILES:
        src = f"{base_dir}/{fname}"
        if src not in repo.files:
            continue
        src_bytes = repo.read_bytes(src)
        for plugin in MCP_SYNC_PLUGINS:
            dst = f"plugins/{plugin}/mcp/{fname}"
            if dst not in repo.files:
                yield Finding("mcp-sync", dst, 1, src, f"missing mirrored MCP file {dst}")
            elif repo.read_bytes(dst) != src_bytes:
                yield Finding("mcp-sync", dst, 1, src, f"{dst} differs from {src}")

    pi_pub = "pi/src/publish_files.mjs"
    mcp_pub = f"{base_dir}/publish_files.mjs"
    if pi_pub in repo.files and mcp_pub in repo.files:
        if repo.read_bytes(pi_pub) != repo.read_bytes(mcp_pub):
            yield Finding("mcp-sync", mcp_pub, 1, pi_pub, f"{mcp_pub} differs from {pi_pub}")


def check_tool_counts(repo: Repo):
    mcp_tools = extract_mcp_tools(repo)
    pi_tools = extract_pi_tools(repo)
    mcp_count = len(mcp_tools)
    pi_count = len(pi_tools)

    mcp_pat = re.compile(
        rf"\b(?:exposes?|includes?|share|all|the|with)\s+{NUM_TOKEN}\s+(?:Postbox\s+)?MCP(?:\s+orchestration)?\s+tools\b"
        rf"|\b{NUM_TOKEN}\s+(?:Postbox\s+)?MCP(?:\s+orchestration)?\s+tools\b"
        rf"|\b{NUM_TOKEN}-tool\s+(?:stdio\s+)?MCP\b"
        rf"|\bexposes?\s+{NUM_TOKEN}\s+tools\s+over\s+JSON-RPC\b",
        re.I,
    )
    pi_explicit_pat = re.compile(
        rf"\b{NUM_TOKEN}\s+(?:validated\s+|native\s+)?Pi\s+tools\b"
        rf"|\bPi\s+(?:Extension|package)\b[^\n]*?\b{NUM_TOKEN}\s+(?:agent\s+|native\s+|validated\s+)?tools\b",
        re.I,
    )
    pi_context_pat = re.compile(
        rf"\b(?:provides?|with)\s+{NUM_TOKEN}\s+(?:agent\s+|native\s+|validated\s+|Pi\s+)?tools\b",
        re.I,
    )

    for path, doc in repo.docs.items():
        if mcp_count:
            for lineno, line in enumerate(doc.raw.split("\n"), 1):
                for match in mcp_pat.finditer(line):
                    raw_num = next(g for g in match.groups() if g is not None)
                    found = parse_number(raw_num)
                    if found != mcp_count:
                        yield Finding(
                            "tool-count",
                            path,
                            lineno,
                            f"mcp:{found}",
                            f"claims {found} MCP tools; server.mjs exports {mcp_count}",
                        )
        if pi_count:
            seen_pi_lines: set[tuple[int, int]] = set()
            for lineno, line in enumerate(doc.raw.split("\n"), 1):
                for match in pi_explicit_pat.finditer(line):
                    raw_num = next(g for g in match.groups() if g is not None)
                    found = parse_number(raw_num)
                    if found != pi_count and (lineno, found) not in seen_pi_lines:
                        seen_pi_lines.add((lineno, found))
                        yield Finding(
                            "tool-count",
                            path,
                            lineno,
                            f"pi:{found}",
                            f"claims {found} Pi tools; pi/src/tools.mjs registers {pi_count}",
                        )
                if path in ("README.md", "docs/HARNESSES.md", "docs/README.md", "pi/README.md"):
                    for match in pi_context_pat.finditer(line):
                        raw_num = next(g for g in match.groups() if g is not None)
                        found = parse_number(raw_num)
                        if found != pi_count and (lineno, found) not in seen_pi_lines:
                            seen_pi_lines.add((lineno, found))
                            yield Finding(
                                "tool-count",
                                path,
                                lineno,
                                f"pi:{found}",
                                f"claims {found} Pi tools; pi/src/tools.mjs registers {pi_count}",
                            )

    if pi_count and "scripts/install-local.sh" in repo.files:
        for lineno, line in enumerate(repo.read("scripts/install-local.sh").split("\n"), 1):
            match = re.search(rf"Pi package.*\b{NUM_TOKEN}\s+tools\b", line, re.I)
            if match:
                found = parse_number(match.group(1))
                if found != pi_count:
                    yield Finding(
                        "tool-count",
                        "scripts/install-local.sh",
                        lineno,
                        f"pi:{found}",
                        f"claims {found} Pi tools; pi/src/tools.mjs registers {pi_count}",
                    )

    if mcp_tools:
        for path in ("docs/CLAUDE_CODE.md", "plugins/antigravity/rules/AGENTS.md", "plugins/codex/AGENTS.md"):
            if path not in repo.docs:
                continue
            raw = repo.docs[path].raw
            missing = [tool for tool in mcp_tools if f"`{tool}`" not in raw]
            if missing:
                yield Finding(
                    "tool-count",
                    path,
                    1,
                    f"missing:{','.join(missing)}",
                    f"omits {len(missing)} MCP tools: {', '.join(missing)}",
                )


def check_scope_parity(repo: Repo):
    scopes = extract_token_scopes(repo)
    if not scopes:
        return
    scope_count_re = re.compile(rf"\b{NUM_TOKEN}\s+(?:closed\s+|token\s+)?scopes\b", re.I)
    for path in ("docs/API.md", "docs/ARCHITECTURE.md", "README.md"):
        if path not in repo.docs:
            continue
        doc = repo.docs[path]
        for scope in scopes:
            if f"`{scope}`" not in doc.raw:
                yield Finding(
                    "scope-parity",
                    path,
                    1,
                    scope,
                    f"omits TokenScope variant `{scope}` from federation/types.rs",
                )
        for lineno, line in enumerate(doc.text.split("\n"), 1):
            for match in scope_count_re.finditer(line):
                claimed = parse_number(match.group(1))
                if claimed != len(scopes):
                    yield Finding(
                        "scope-parity",
                        path,
                        lineno,
                        f"count:{claimed}",
                        f"claims {claimed} scopes; federation/types.rs defines {len(scopes)}",
                    )
    if "docs/API.md" in repo.docs and "relay" in scopes:
        fwd = re.search(
            r"###\s+`POST /api/federation/forward`([\s\S]*?)(?:\n##|\n###|\Z)",
            repo.docs["docs/API.md"].raw,
        )
        if not fwd:
            yield Finding(
                "scope-parity",
                "docs/API.md",
                1,
                "forward:missing",
                "docs/API.md is missing a `POST /api/federation/forward` section",
            )
        elif "`relay`" not in fwd.group(1):
            line = repo.docs["docs/API.md"].line_at(fwd.start())
            yield Finding(
                "scope-parity",
                "docs/API.md",
                line,
                "forward:relay",
                "POST /api/federation/forward section must document `relay` scope",
            )


def normalize_api_path(route_path: str) -> str:
    base = route_path.partition("?")[0].rstrip("/")
    return re.sub(r"\{[^}]+\}", "{}", base)


def check_api_routes(repo: Repo):
    if "docs/API.md" not in repo.docs:
        return
    routes = extract_api_routes(repo)
    doc = repo.docs["docs/API.md"]
    api_text = doc.raw
    for method, rpath in sorted(routes):
        pattern = method + r"\s+" + re.sub(r"\\\{[^}]+\\\}", r"\{[^}]+\}", re.escape(rpath)) + r"(?![/\w-])"
        if not re.search(pattern, api_text):
            yield Finding(
                "api-undocumented",
                "docs/API.md",
                1,
                f"{method} {rpath}",
                f"active route {method} {rpath} is absent from docs/API.md",
            )

    if routes:
        normalized_live = {(m, normalize_api_path(p)) for m, p in routes}
        seen_ghosts: set[tuple[str, str]] = set()
        doc_route_re = re.compile(r"\b(GET|POST|PUT|DELETE|PATCH)\s+(/api/[A-Za-z0-9_./{}-]+)")
        for lineno, span in doc.spans:
            for match in doc_route_re.finditer(span):
                method, raw_path = match.group(1), match.group(2)
                norm = normalize_api_path(raw_path)
                if (method, norm) not in normalized_live and (method, norm) not in seen_ghosts:
                    seen_ghosts.add((method, norm))
                    yield Finding(
                        "api-ghost",
                        "docs/API.md",
                        lineno,
                        f"{method} {raw_path}",
                        f"documented route {method} {raw_path} is not registered in postbox-server",
                    )


def is_allowed_ipv4(ip_text: str, prefix: str | None) -> bool:
    try:
        addr = ipaddress.IPv4Address(ip_text)
    except ValueError:
        return True
    if addr.is_loopback or addr.is_unspecified:
        return True
    # Allow the RFC 6598 CGNAT/Tailscale CIDR range literal (100.64.0.0/10) and RFC 5737 doc ranges.
    if ip_text == "100.64.0.0" and prefix == "10":
        return True
    allowed_nets = (
        ipaddress.IPv4Network("192.0.2.0/24"),
        ipaddress.IPv4Network("198.51.100.0/24"),
        ipaddress.IPv4Network("203.0.113.0/24"),
    )
    if any(addr in net for net in allowed_nets):
        return True
    return False


def check_prose_and_hygiene(repo: Repo):
    for path, doc in repo.docs.items():
        # 1. Truncation markers across raw file.
        for lineno, line in enumerate(doc.raw.split("\n"), 1):
            for pat in TRUNCATION_RES:
                if pat.search(line):
                    yield Finding("truncation-marker", path, lineno, pat.pattern, f"truncation marker: {line.strip()[:80]}")
                    break

        # 2. Em dashes and en dashes (raw lines minus HTML comments).
        uncommented = COMMENT.sub(lambda m: blank(m.group()), doc.raw)
        for lineno, line in enumerate(uncommented.split("\n"), 1):
            for ch, label in (("\u2014", "em dash"), ("\u2013", "en dash")):
                if ch in line:
                    yield Finding("prose-dash", path, lineno, label, f"{label}: {line.strip()[:70]}", line.count(ch))

        # 3. Hype / slang in prose (skip verbatim third-party license text).
        if path != "THIRD_PARTY_NOTICES.md":
            for lineno, line in enumerate(doc.text.split("\n"), 1):
                cleaned = re.sub(r"\]\([^)]*\)", "]", line)
                for match in SLANG_RE.finditer(cleaned):
                    yield Finding("prose-slang", path, lineno, match.group().lower(), f"slang: {line.strip()[:70]}")

        # 4. Privacy leaks (local home paths, real tailnet domains, secrets, private non-example IPs).
        for lineno, line in enumerate(doc.raw.split("\n"), 1):
            for match in LOCAL_PATH_RE.finditer(line):
                yield Finding("privacy-leak", path, lineno, match.group(), f"local user path: {match.group()}")
            for match in PRIVATE_TAILNET_RE.finditer(line):
                yield Finding("privacy-leak", path, lineno, match.group().lower(), f"private tailnet domain: {match.group()}")
            for pat in SECRET_TOKEN_RES:
                match = pat.search(line)
                if match:
                    yield Finding("privacy-leak", path, lineno, "secret", "hardcoded token or private key material")
            for match in IPV4_RE.finditer(line):
                ip_text, prefix = match.group(1), match.group(2)
                if not is_allowed_ipv4(ip_text, prefix):
                    yield Finding("privacy-leak", path, lineno, ip_text, f"non-allowlisted IPv4 address: {ip_text}")

        # 5. Prose word size budgets.
        if path == "README.md":
            cls = "root"
        elif match_any(path, REFERENCE_DOCS):
            cls = "reference"
        elif path.endswith("README.md") and path != "docs/README.md":
            cls = "guide"
        elif match_any(path, USER_DOCS):
            cls = "user"
        else:
            cls = "reference"
        words = word_count(doc)
        if words > BUDGET[cls]:
            yield Finding(
                "size-budget",
                path,
                1,
                cls,
                f"{words} prose words exceeds {cls} budget {BUDGET[cls]}",
                words - BUDGET[cls],
            )


def check_duplicates(repo: Repo):
    items: list[tuple[str, int, set[tuple[str, ...]], str]] = []
    index: dict[tuple[str, ...], set[int]] = defaultdict(set)
    exempt_pair = frozenset(SKILL_PAIR)

    for path, doc in repo.docs.items():
        if path == "THIRD_PARTY_NOTICES.md":
            continue
        for line, text in paragraphs(doc):
            words = re.findall(r"[a-z0-9_.-]+", re.sub(r"\]\([^)]*\)", "]", text).lower())
            if len(words) < 20:
                continue
            shingles = {tuple(words[i : i + 4]) for i in range(len(words) - 3)}
            idx = len(items)
            for shingle in shingles:
                index[shingle].add(idx)
            items.append((path, line, shingles, text))

    pairs: Counter[tuple[int, int]] = Counter()
    for owners in index.values():
        if 1 < len(owners) <= 40:
            for a in owners:
                for b in owners:
                    if a < b and items[a][0] != items[b][0]:
                        pairs[a, b] += 1

    reported: set[int] = set()
    for (a, b), shared in sorted(pairs.items()):
        if frozenset({items[a][0], items[b][0]}) == exempt_pair:
            continue
        denom = min(len(items[a][2]), len(items[b][2]))
        if b not in reported and denom > 0 and shared / denom >= 0.75:
            reported.add(b)
            yield Finding(
                "dup-paragraph",
                items[b][0],
                items[b][1],
                items[a][0],
                f"repeats {items[a][0]}:{items[a][1]}: {items[b][3][:60]}",
            )


def all_findings(repo: Repo, edges: list[dict]) -> list[Finding]:
    found = [
        *check_links(repo, edges),
        *check_navigation(repo, edges),
        *check_mentions(repo, edges),
        *check_guides(repo),
        *check_references(repo),
        *check_version_parity(repo),
        *check_sync_pairs(repo),
        *check_tool_counts(repo),
        *check_scope_parity(repo),
        *check_api_routes(repo),
        *check_prose_and_hygiene(repo),
        *check_duplicates(repo),
    ]
    return sorted(found, key=lambda f: (f.rule, f.path, f.line, f.detail))


# --- Baseline ratchet, graph export, and CLI ----------------------------------

def totals(findings: list[Finding]) -> Counter[tuple[str, str, str]]:
    counts: Counter[tuple[str, str, str]] = Counter()
    for finding in findings:
        counts[finding.rule, finding.path, finding.detail] += finding.count
    return counts


def read_baseline(path: Path) -> dict[tuple[str, str, str], int]:
    rows: dict[tuple[str, str, str], int] = {}
    if not path.exists():
        return rows
    for line in path.read_text(encoding="utf-8").splitlines():
        if line and not line.startswith("#"):
            rule, name, detail, count = line.split("\t")
            rows[rule, name, detail] = int(count)
    return rows


def write_baseline(path: Path, rows: dict[tuple[str, str, str], int]) -> None:
    header = "# Ratchet of scripts/check_docs_guide.py: rule, file, detail, count. HARD rules take zero rows.\n"
    body = "".join(f"{r}\t{p}\t{d}\t{n}\n" for (r, p, d), n in sorted(rows.items()))
    atomic_write_text(path, header + body)


def compare(findings: list[Finding], baseline: dict[tuple[str, str, str], int]) -> tuple[list[str], list[str]]:
    now = totals(findings)
    problems: list[str] = []
    stale: list[str] = []
    first: dict[tuple[str, str, str], Finding] = {}
    for finding in findings:
        first.setdefault((finding.rule, finding.path, finding.detail), finding)

    for key, count in sorted(now.items()):
        limit = 0 if key[0] in HARD else baseline.get(key, 0)
        if count > limit:
            finding = first[key]
            suffix = f" ({count}, baseline {limit})" if limit else ""
            problems.append(f"{finding.path}:{finding.line}: [{finding.rule}] {finding.message}{suffix}")

    for key, limit in sorted(baseline.items()):
        if key[0] in HARD:
            problems.append(f"baseline: [{key[0]}] is a hard rule and takes no row ({key[1]})")
        elif now.get(key, 0) < limit:
            stale.append(
                f"baseline: stale row [{key[0]}] {key[1]} {key[2]}: {now.get(key, 0)} now, {limit} in file (run --tighten)"
            )
    return problems, stale


def build_graph(repo: Repo, edges: list[dict], findings: list[Finding]) -> dict:
    root_dist = distances(edges, "README.md") if "README.md" in repo.docs else {}
    hub_dist = distances(edges, "docs/README.md") if "docs/README.md" in repo.docs else {}
    inbound: dict[str, set[str]] = defaultdict(set)
    outbound: dict[str, set[str]] = defaultdict(set)
    for edge in edges:
        if edge["to"] and edge["to"] != edge["from"]:
            inbound[edge["to"]].add(edge["from"])
            outbound[edge["from"]].add(edge["to"])

    nodes = [
        {
            "path": p,
            "title": doc.headings[0][2] if doc.headings else "",
            "prose_words": word_count(doc),
            "lines": doc.raw.count("\n"),
            "clicks_from_root_readme": root_dist.get(p),
            "clicks_from_docs_readme": hub_dist.get(p),
            "inbound": sorted(inbound[p]),
            "outbound": sorted(outbound[p]),
            "headings": [{"line": h[0], "level": h[1], "title": h[2], "anchor": h[3]} for h in doc.headings],
        }
        for p, doc in repo.docs.items()
    ]
    return {
        "summary": {
            "documents": len(nodes),
            "edges": len(edges),
            "document_edges": sum(1 for e in edges if e["to"]),
            "orphans_from_root_readme": [p for p in repo.docs if p not in root_dist],
            "orphans_from_docs_readme": [p for p in repo.docs if p not in hub_dist],
            "clicks_histogram": dict(sorted(Counter(str(root_dist.get(p, "unreachable")) for p in repo.docs).items())),
            "findings_by_rule": dict(sorted(Counter(f.rule for f in findings).items())),
        },
        "nodes": nodes,
        "edges": edges,
        "findings": [f.__dict__ for f in findings],
    }


def main(argv: list[str] | None = None) -> int:
    parser = argparse.ArgumentParser(description=__doc__, formatter_class=argparse.RawDescriptionHelpFormatter)
    parser.add_argument("--root", type=Path, default=HERE.parent)
    parser.add_argument("--baseline", type=Path, default=DEFAULT_BASELINE)
    parser.add_argument("--no-baseline", action="store_true", help="show every finding and exit 1 if any exist")
    parser.add_argument("--tighten", action="store_true", help="lower the baseline to current findings")
    parser.add_argument("--strict", action="store_true", help="fail on stale baseline rows as well")
    parser.add_argument("--init-baseline", action="store_true", help="write an initial baseline file")
    parser.add_argument("--graph", type=Path, help="write the link graph and findings as JSON")
    parser.add_argument("--rule", action="append", help="filter output to one or more rules")
    args = parser.parse_args(argv)

    repo = Repo(args.root.resolve())
    edges = repo.edges()
    findings = all_findings(repo, edges)

    if args.graph:
        atomic_write_text(args.graph, json.dumps(build_graph(repo, edges, findings), indent=1) + "\n")

    if args.init_baseline:
        if args.baseline.exists():
            parser.error(f"{args.baseline} exists: use --tighten")
        write_baseline(args.baseline, {k: n for k, n in totals(findings).items() if k[0] not in HARD})

    if args.tighten:
        now = totals(findings)
        write_baseline(
            args.baseline,
            {k: min(n, now[k]) for k, n in read_baseline(args.baseline).items() if now.get(k) and k[0] not in HARD},
        )

    if args.no_baseline:
        shown = [f for f in findings if not args.rule or f.rule in args.rule]
        problems = [f"{f.path}:{f.line}: [{f.rule}] {f.message}" for f in shown]
    else:
        problems, stale = compare(findings, read_baseline(args.baseline))
        if args.strict:
            problems += stale
        elif stale:
            print(f"note: {len(stale)} baseline rows are stale: run --tighten")
        if args.rule:
            problems = [p for p in problems if any(f"[{r}]" in p for r in args.rule)]

    for problem in problems:
        print(problem)

    by_rule = Counter(m.group(1) for p in problems if (m := re.search(r"\[([\w-]+)\]", p)))
    summary = "".join(
        f"\n  {count:4d}  {rule}{'  (hard)' if rule in HARD else ''}"
        for rule, count in sorted(by_rule.items())
    )
    print(f"DOCS GUIDE {'FAIL' if problems else 'PASS'} ({len(problems)} problems in {len(repo.docs)} documents){summary}")
    return 1 if problems else 0


if __name__ == "__main__":
    sys.exit(main())
