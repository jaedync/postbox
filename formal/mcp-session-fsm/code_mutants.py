"""Run each source mutation in isolation. Only a state comparison counts."""

import json
import os
from pathlib import Path
import re
import shutil
import signal
import subprocess
import tempfile

SUITE = Path(__file__).resolve().parent
ROOT = SUITE.parents[1]
PLUGIN = Path("plugins/antigravity/mcp")
CHANGES = [
    ("reuse-generation", "server.mjs:280", "registrationGen + 1", "registrationGen"),
    ("wrong-owner", "server.mjs:2308", "{ registrationGen, promise }", "{ registrationGen: registrationGen + 1, promise }"),
    ("no-join", "server.mjs:2246", "session.registerTask?.registrationGen === registrationGen", "false"),
    ("sync-finally", "server.mjs:2249", "Promise.resolve().then(async () => {", "(async () => {"),
    ("retain-task", "server.mjs:2305", "session.registerTask = null", "return"),
    ("probe-owner", "server.mjs:2051", "if (ownsProbe())", "if (true)"),
    ("probe-success", "server.mjs:2054", "if (!ownsProbe()) return;", "if (false) return;"),
    ("skip-local-check", "server.mjs:2042", "lastConn?.mode === \"local\"", "false"),
    ("ignore-health", "server.mjs:2047", "if (!health.ok)", "if (false)"),
    ("leak-retry", "server.mjs:2005", "clearTimeout(reconnectTimer);", "if (next.phase !== \"Closed\") clearTimeout(reconnectTimer);"),
    ("duplicate-retry", "server.mjs:2008", "reconnectTimer = setTimeout", "setTimeout(() => void registerInBackground(), next.delayMs); reconnectTimer = setTimeout"),
    ("omit-retry", "server.mjs:2007", "next.phase === \"Backoff\"", "false"),
    ("flat-retry", "server.mjs:152", "baseMs * 2 ** exp", "baseMs"),
    ("uncapped", "server.mjs:152", "Math.min(baseMs * 2 ** exp, maxMs)", "baseMs * 2 ** exp"),
    ("no-heartbeat", "server.mjs:2296", "startHeartbeat(registrationGen);", "void registrationGen;"),
    ("keep-heartbeat", "server.mjs:2001", "clearInterval(session.heartbeatTimer);", "void session.heartbeatTimer;"),
    ("wrong-handle", "server.mjs:2293", "resp.data.handle", "null"),
    ("stale-heartbeat", "server.mjs:2190", "isOnline() && session.registration.registrationGen === registrationGen", "isOnline()"),
    ("ignore-forgotten", "server.mjs:2225", "err?.status === 403", "false"),
    ("lose-on-503", "server.mjs:2219", "shouldInvalidateConn(err)", "shouldInvalidateConn(err) || err?.status === 503"),
    ("keep-dead-connection", "server.mjs:2220", "session.conn = null", "void activeConn"),
    ("revive-closed", "server.mjs:2271", "if (isClosed()) {", "if (isClosed()) { startHeartbeat(registrationGen);"),
    ("no-compensation", "server.mjs:2271", "if (isClosed())", "if (false)"),
    ("reset-cache", "server.mjs:2299", "shouldInvalidateConn(err)", "false"),
    ("all-transient", "server.mjs:2019", "isTransientWaitError(err)", "true"),
    ("no-transient", "server.mjs:2019", "isTransientWaitError(err)", "false"),
    ("drop-on-503", "server.mjs:2299", "shouldInvalidateConn(err)", "true"),
    ("remote-mode", "daemon.mjs:1446", "\"REMOTE_CONNECTED\"", "\"RESOLVE\""),
    ("private-dir", "daemon.mjs:391", "0o700", "0o750"),
    ("reject-link", "daemon.mjs:526", "fs.lstatSync(filePath).isSymbolicLink()", "false"),
    ("wrong-scope", "daemon.mjs:1285", "scope !== \"agent\"", "false"),
    ("file-mode", "daemon.mjs:550", "0o600", "0o640"),
    ("no-rename", "daemon.mjs:554", "fs.renameSync(tmpPath, filePath);", "void tmpPath;"),
    ("orphan-temp", "daemon.mjs:566", "fs.unlinkSync(tmpPath);", "void tmpPath;"),
    ("stale-pid", "daemon.mjs:1616", "childAlive && child.pid", "child.pid"),
    ("no-pid", "daemon.mjs:1617", "writePidFileAtomic(pidFile, { pid: child.pid, addr: localAddr });", "void pidFile;"),
    ("lose-local-token", "daemon.mjs:1556", "token,", "token: null,"),
]
# Exit 42 only for an observed mismatch, never for syntax or setup errors.
RUN = """
import { replay, races } from './formal/mcp-session-fsm/replay.mjs';
try { await replay(); await races(); }
catch (error) {
  if (error.code !== 'ERR_ASSERTION' || !error.message.startsWith('MISMATCH trace ')) throw error;
  console.log(error.message.split('\\n')[0]);
  process.exitCode = 42;
}
"""


def verify(work, name, *, kill):
    with tempfile.TemporaryDirectory(dir=work) as scratch:
        with subprocess.Popen(
            ["node", "--input-type=module", "--eval", RUN], cwd=work,
            stdout=subprocess.PIPE, stderr=subprocess.PIPE, text=True,
            env={**os.environ, "TMPDIR": scratch}, start_new_session=True,
        ) as run:
            try:
                stdout, stderr = run.communicate(timeout=60)
            except BaseException:
                try:
                    os.killpg(run.pid, signal.SIGKILL)
                except ProcessLookupError:
                    run.wait()
                run.communicate()
                raise
        if any(Path(scratch).iterdir()):
            raise RuntimeError(f"{name}: replay left temporary files")
    mismatch = re.fullmatch(r"MISMATCH trace .+ field \w+", stdout.strip())
    if kill and run.returncode == 42 and mismatch:
        print(f"{name}: {mismatch[0]}", flush=True)
    elif not kill and run.returncode == 0:
        print(f"{name}: clean", flush=True)
    else:
        detail = "survived" if run.returncode == 0 else "unexpected exit"
        raise RuntimeError(f"{name} {detail} {run.returncode}: {stdout}\n{stderr[-1600:]}")


def mutate(work, change, *, kill=True):
    name, location, old, new = change
    filename, line = location.split(":")
    path = work / PLUGIN / filename
    clean = path.read_bytes()
    lines = clean.decode().splitlines(keepends=True)
    index = int(line) - 1
    if lines[index].count(old) != 1 or old == new:
        raise ValueError(f"Review drift at {location}")
    lines[index] = lines[index].replace(old, new)
    if name == "sync-finally":
        # The IIFE can finish its catch/finally before registerTask is installed.
        if lines[2306].strip() != "});":
            raise ValueError("Review async closure at server.mjs:2307")
        lines[2306] = lines[2306].replace("});", "})();")
    try:
        path.write_text("".join(lines), encoding="utf-8")
        verify(work, name, kill=kill)
    finally:
        path.write_bytes(clean)


def main():
    checks = json.loads((SUITE / "fv.json").read_text(encoding="utf-8"))["checks"]
    sites = {c["name"][7:]: c["mirrors"].split()[0] for c in checks if c["name"].startswith("mutant-")}
    changes = {name: site for name, site, *_ in CHANGES}
    if len(changes) != len(CHANGES) or len(changes) < 30 or not sites.items() <= changes.items():
        raise ValueError("Each model mutant needs a matching JavaScript change")
    # Import replay directly. The separate byte-identity test cannot kill any change.
    with tempfile.TemporaryDirectory(prefix="mcp-mutants-") as directory:
        work = Path(directory)
        for relative in [PLUGIN, SUITE.relative_to(ROOT)]:
            shutil.copytree(ROOT / relative, work / relative)
        verify(work, "control before", kill=False)
        mutate(work, ("negative control", "server.mjs:264", "failures: 0", "failures: 0 + 0"), kill=False)
        mutate(work, ("positive control", "server.mjs:264", "failures: 0", "failures: 1"))
        for change in CHANGES:
            mutate(work, change)
        verify(work, "control after", kill=False)
    print(f"{len(changes)} changes caught; positive and negative controls passed")


if __name__ == "__main__":
    main()
