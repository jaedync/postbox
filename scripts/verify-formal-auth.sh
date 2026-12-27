#!/usr/bin/env bash
# Verify formal/auth-toctou: manifest validation, git drift check, Quint typecheck,
# and exhaustive TLC verification across the faithful model and all injected mutants.

set -euo pipefail

REPO_ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
cd "$REPO_ROOT"

RECORD_DIR="${REPO_ROOT}/formal/auth-toctou"
DRIFT_ONLY=0
STRICT=0
ONLY_ARGS=()

while [[ $# -gt 0 ]]; do
  case "$1" in
    --drift-only)
      DRIFT_ONLY=1
      shift
      ;;
    --strict)
      STRICT=1
      shift
      ;;
    --only)
      [[ $# -ge 2 ]] || { echo "verify-formal-auth error: --only requires a check name" >&2; exit 2; }
      ONLY_ARGS+=("$2")
      shift 2
      ;;
    -h|--help)
      cat <<'EOF'
Usage: scripts/verify-formal-auth.sh [--drift-only] [--strict] [--only <name>]

Options:
  --drift-only   Validate fv.json, mutant anchors, git drift, and Quint syntax (if installed)
  --strict       Fail if Quint or Java 17+ is not installed
  --only <name>  Run only the named check from formal/auth-toctou/fv.json (repeatable)
EOF
      exit 0
      ;;
    *)
      printf 'verify-formal-auth error: unknown option: %s\n' "$1" >&2
      exit 2
      ;;
  esac
done

command -v node >/dev/null 2>&1 || { echo "verify-formal-auth error: node is required" >&2; exit 1; }

CACHE_HOME="${XDG_CACHE_HOME:-${HOME}/.cache}"

find_quint() {
  if [[ -n "${QUINT_BIN:-}" && -x "${QUINT_BIN}" ]]; then
    printf '%s\n' "${QUINT_BIN}"
    return 0
  fi
  if command -v quint >/dev/null 2>&1; then
    command -v quint
    return 0
  fi
  local candidate
  for candidate in \
    "${CACHE_HOME}/pi-formal-verification"/quint-*/node_modules/.bin/quint \
    "${CACHE_HOME}/formal-verify"/quint-*/node_modules/.bin/quint; do
    if [[ -x "$candidate" ]]; then
      printf '%s\n' "$candidate"
      return 0
    fi
  done
  return 1
}

find_java_home() {
  if [[ -n "${JAVA_HOME:-}" && -x "${JAVA_HOME}/bin/java" ]]; then
    printf '%s\n' "${JAVA_HOME}"
    return 0
  fi
  if command -v java >/dev/null 2>&1; then
    local jbin
    jbin="$(readlink -f "$(command -v java)")"
    printf '%s\n' "$(dirname "$(dirname "$jbin")")"
    return 0
  fi
  local candidate
  for candidate in \
    "${CACHE_HOME}/pi-formal-verification"/jdk-* \
    "${CACHE_HOME}/pi-formal-verification"/jre-* \
    "${CACHE_HOME}/formal-verify"/jdk-* \
    "${CACHE_HOME}/formal-verify"/jre-*; do
    if [[ -x "${candidate}/bin/java" ]]; then
      printf '%s\n' "$candidate"
      return 0
    fi
  done
  return 1
}

QUINT_PATH="$(find_quint || true)"
JAVA_DIR="$(find_java_home || true)"

SCRATCH_ROOT="$(mktemp -d "${TMPDIR:-/tmp}/postbox-fv-XXXXXX")"
cleanup() {
  rm -rf "$SCRATCH_ROOT"
}
trap cleanup EXIT INT TERM

node --input-type=module - "$RECORD_DIR" "$DRIFT_ONLY" "$STRICT" "$QUINT_PATH" "$JAVA_DIR" "$SCRATCH_ROOT" ${ONLY_ARGS[@]+"${ONLY_ARGS[@]}"} <<'NODE'
import { execFileSync, spawnSync } from "node:child_process";
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { createServer } from "node:net";
import { basename, join } from "node:path";

const [recordDir, driftOnlyArg, strictArg, quintPath, javaHome, scratchRoot, ...onlyNames] = process.argv.slice(2);
const driftOnly = driftOnlyArg === "1";
const strict = strictArg === "1";

const manifestPath = join(recordDir, "fv.json");
const manifest = JSON.parse(readFileSync(manifestPath, "utf8"));
const specPath = join(recordDir, manifest.spec);
const specSource = readFileSync(specPath, "utf8");

if (!Array.isArray(manifest.invariants) || manifest.invariants.length === 0) {
  console.error("verify-formal-auth error: fv.json has no invariants");
  process.exit(1);
}
if (!Array.isArray(manifest.checks) || manifest.checks.length === 0) {
  console.error("verify-formal-auth error: fv.json has no checks");
  process.exit(1);
}

const byName = new Map(manifest.checks.map((c) => [c.name, c]));

for (const name of onlyNames) {
  if (!byName.has(name)) {
    console.error(`verify-formal-auth error: unknown --only check name: ${name}`);
    process.exit(2);
  }
}

function replacementsFor(checkName, seen = new Set()) {
  if (seen.has(checkName)) {
    throw new Error(`cycle in base checks at ${checkName}`);
  }
  seen.add(checkName);
  const item = byName.get(checkName);
  if (!item) {
    throw new Error(`unknown check: ${checkName}`);
  }
  const baseReps = item.base ? replacementsFor(item.base, seen) : [];
  return [...baseReps, ...(item.replace ?? [])];
}

function applyReplacements(source, replacements, checkName) {
  let out = source;
  for (const rep of replacements) {
    const first = out.indexOf(rep.from);
    if (first === -1) {
      throw new Error(`check ${checkName}: replacement anchor not found: ${JSON.stringify(rep.from)}`);
    }
    if (out.indexOf(rep.from, first + 1) !== -1) {
      throw new Error(`check ${checkName}: replacement anchor is ambiguous: ${JSON.stringify(rep.from)}`);
    }
    out = out.slice(0, first) + rep.to + out.slice(first + rep.from.length);
  }
  return out;
}

// 1. Validate every check variant anchor compiles structurally against the spec.
for (const item of manifest.checks) {
  applyReplacements(specSource, replacementsFor(item.name), item.name);
}

// 2. Verify every covered file exists and check git drift against syncCommit.
const coveredPaths = manifest.covers.map((c) => c.path);
const missingCovered = coveredPaths.filter((p) => !existsSync(p));
if (missingCovered.length > 0) {
  console.error(`verify-formal-auth error: covered files missing on disk:\n${missingCovered.join("\n")}`);
  process.exit(1);
}
const diff = execFileSync(
  "git",
  ["diff", "--name-only", manifest.syncCommit, "--", ...coveredPaths],
  { encoding: "utf8" }
).trim();
if (diff) {
  console.error(`Formal verification drift detected in formal/auth-toctou after ${manifest.syncCommit}:\n${diff}`);
  process.exit(1);
}
console.log(`in sync: no covered file changed after ${manifest.syncCommit.slice(0, 7)} (${manifest.checks.length} checks validated)`);

const toolEnv = {
  ...process.env,
  NO_PROXY: "localhost,127.0.0.1,::1",
  no_proxy: "localhost,127.0.0.1,::1",
};
if (javaHome) {
  toolEnv.JAVA_HOME = javaHome;
  toolEnv.PATH = `${join(javaHome, "bin")}:${toolEnv.PATH ?? ""}`;
}

if (quintPath) {
  const tc = spawnSync(quintPath, ["typecheck", specPath], { encoding: "utf8", env: toolEnv });
  if (tc.status !== 0) {
    console.error(`verify-formal-auth error: quint typecheck failed:\n${tc.stdout}\n${tc.stderr}`);
    process.exit(1);
  }
  console.log(`quint typecheck: ok (${manifest.spec})`);
  // Compare the one-step traces in the HTTP test with all seven Boolean inputs to lanAllowed.
  const grants = JSON.parse(readFileSync(join(recordDir, "lan-grants.json"), "utf8"));
  if (!Array.isArray(grants) || grants.some((i) => !Number.isInteger(i) || i < 0 || i >= 128)) {
    throw new Error("Invalid LAN trace index");
  }
  const inputs = "0.to(127).filter(i => lanAllowed(i % 2 == 1, {peerLan: i % 4 >= 2, proxied: i % 8 >= 4, " +
    "trusted: i % 16 >= 8, xffLan: i % 32 >= 16, hostOk: i % 64 >= 32, hostMatches: i < 64}))";
  const replay = spawnSync(quintPath, ["-q", "--backend=typescript", "-r", specPath + "::postbox_protocol"], {
    input: `${inputs} == Set(${grants.join(",")})\n`, encoding: "utf8", env: toolEnv,
  });
  if (replay.status !== 0 || replay.stdout.trim() !== "true") {
    throw new Error(`LAN grants differ from Quint. Check lan-grants.json.\n${replay.stdout}\n${replay.stderr}`);
  }
  console.log("LAN conformance: Quint agrees with all 128 HTTP test cases");
} else if (driftOnly) {
  console.log("Notice: quint not installed; manifest and drift check passed.");
}

if (driftOnly) {
  process.exit(0);
}

if (!quintPath || !javaHome) {
  const missing = [!quintPath ? "quint" : null, !javaHome ? "java (JDK/JRE 17+)" : null].filter(Boolean).join(", ");
  if (strict) {
    console.error(`verify-formal-auth error: missing required formal verification tools: ${missing}`);
    process.exit(1);
  }
  console.log(`Notice: ${missing} not installed; skipping TLC model checking (pass --strict to require).`);
  process.exit(0);
}

function reservePort() {
  return new Promise((resolvePort, reject) => {
    const srv = createServer();
    srv.unref();
    srv.on("error", reject);
    srv.listen(0, "127.0.0.1", () => {
      const addr = srv.address();
      const port = typeof addr === "object" && addr ? addr.port : 0;
      srv.close(() => resolvePort(port));
    });
  });
}

function parseTlc(output, status) {
  const clean = output.replace(/\u001b\[[0-9;]*m/g, "");
  const statesMatch = clean.match(/(\d[\d,]*)\s+states generated,\s+(\d[\d,]*)\s+distinct states found/);
  const depthMatch = clean.match(/The depth of the complete state graph search is (\d+)/)
    ?? clean.match(/State\s+(\d+):/g)?.slice(-1)[0]?.match(/(\d+)/);
  const generated = statesMatch ? Number(statesMatch[1].replaceAll(",", "")) : null;
  const distinct = statesMatch ? Number(statesMatch[2].replaceAll(",", "")) : null;
  const depth = depthMatch ? Number(depthMatch[1]) : null;

  if (status === 0 && (/\[ok\]\s+No violation found/i.test(clean) || /Model checking completed\. No error has been found/i.test(clean))) {
    return { result: "pass", generated, distinct, depth, message: null };
  }
  if (/\[violation\]\s+Found an issue/i.test(clean) || /Invariant .* is violated/i.test(clean)) {
    return { result: "violation", generated, distinct, depth, message: null };
  }
  const tail = clean.trim().split("\n").slice(-10).join("\n");
  return { result: "error", generated, distinct, depth, message: tail };
}

const onlySet = new Set(onlyNames);
const selected = manifest.checks.filter((c) => onlySet.size === 0 || onlySet.has(c.name));

let passed = 0;
for (const item of selected) {
  const variant = applyReplacements(specSource, replacementsFor(item.name), item.name);
  const invariants = item.expect === "pass" ? manifest.invariants : [item.expect.violates];
  const workers = item.expect === "pass" ? "auto" : "1";
  const scratch = mkdtempSync(join(scratchRoot, "run-"));
  try {
    const tmpSpec = join(scratch, basename(manifest.spec));
    const tlcCfg = join(scratch, "tlc.json");
    writeFileSync(tmpSpec, variant);
    writeFileSync(tlcCfg, JSON.stringify({ workers, maxHeap: "-Xmx4G" }));
    const port = await reservePort();
    const started = Date.now();
    const res = spawnSync(
      quintPath,
      [
        "verify",
        tmpSpec,
        "--backend=tlc",
        "--verbosity=3",
        `--server-endpoint=localhost:${port}`,
        `--tlc-config=${tlcCfg}`,
        `--invariant=${invariants.join(",")}`,
      ],
      { cwd: scratch, encoding: "utf8", env: toolEnv, maxBuffer: 256 * 1024 * 1024 }
    );
    const seconds = ((Date.now() - started) / 1000).toFixed(1);
    const parsed = parseTlc(`${res.stdout}\n${res.stderr}`, res.status);
    const expectedText = item.expect === "pass" ? "pass" : `violates ${item.expect.violates}`;
    const ok = item.expect === "pass" ? parsed.result === "pass" : parsed.result === "violation";
    if (ok) passed += 1;
    const statesStr = parsed.distinct === null
      ? ""
      : `, ${parsed.distinct} distinct states (${parsed.generated} generated), depth ${parsed.depth}`;
    const gotText = parsed.result === "violation" ? `violation of ${invariants.join(",")}` : parsed.result;
    console.log(`${ok ? "ok  " : "FAIL"} ${item.name}: expected ${expectedText}, got ${gotText}${statesStr} (${seconds} s)`);
    if (parsed.message) {
      console.error(parsed.message);
    }
  } finally {
    rmSync(scratch, { recursive: true, force: true });
  }
}

console.log(`\n${passed} of ${selected.length} formal auth checks gave the expected result.`);
process.exit(passed === selected.length ? 0 : 1);
NODE
