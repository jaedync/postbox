"""Check per-callback fairness and three lost-response controls on the full relation."""

import json
import os
from pathlib import Path
import re
import subprocess
import tempfile

SUITE = Path(__file__).resolve().parent
MODEL = SUITE / "mcpSessionFsm.qnt"
# Drop one callback from both Next and its fairness condition. Other inputs
# (including shutdown) remain available, but the scheduler cannot force them.
LOST = {
    "AttemptsSettle": ("all { p.requests > 0, peer(y, event) }", "all { false, peer(y, event) }"),
    "DrainOnClose": ("action dialReply = all {", "action dialReply = all { not(p.closed),"),
    "StartupSettles": ("action listening = all {", "action listening = all { false,"),
}


def check(prop, loss=None, variant="at-sync"):
    source = MODEL.read_text(encoding="utf-8")
    if variant == "fixed":
        manifest = json.loads((SUITE / "fv.json").read_text(encoding="utf-8"))
        fixed = next(c for c in manifest["checks"] if c["name"] == variant)
        for edit in fixed["replace"]:
            if source.count(edit["from"]) != 1:
                raise ValueError("Review the fixed variant")
            source = source.replace(edit["from"], edit["to"])
    if loss:
        anchor, change = loss
        if source.count(anchor) != 1:
            raise ValueError("Review callback guard: " + anchor)
        source = source.replace(anchor, change)
    with tempfile.TemporaryDirectory(prefix="mcp-progress-") as scratch:
        spec = Path(scratch) / MODEL.name
        spec.write_text(source, encoding="utf-8")
        config = spec.with_suffix(".json")
        with tempfile.NamedTemporaryFile(mode="w", dir=scratch, delete=False) as tmp:
            json.dump({"workers": "1", "maxHeap": "-Xmx1G"}, tmp)
        Path(tmp.name).replace(config)
        env = {**os.environ, "TMPDIR": scratch, "NODE_OPTIONS": "--import=" + (SUITE / "endpoint.mjs").as_uri()}
        run = subprocess.run(
            ["quint", "verify", str(spec), "--backend=tlc", "--verbosity=3",
             f"--tlc-config={config}", f"--temporal={prop}"],
            cwd=scratch, env=env, stdout=subprocess.PIPE, stderr=subprocess.STDOUT, text=True, check=False,
        )
    expected = "Temporal property q_temporalProps was violated." if loss else "Model checking completed. No error has been found."
    if run.returncode != int(bool(loss)) or expected not in run.stdout:
        lines = [line for line in run.stdout.splitlines() if "Error:" in line or "error:" in line]
        raise RuntimeError(f"{prop}: unexpected TLC outcome {run.returncode}: {lines}\n" + run.stdout[-1000:])
    # Progress lines can precede the final counts on longer runs.
    counts = re.findall(r"^(\d+) states generated, (\d+) distinct states found", run.stdout, re.M)
    depth = re.search(r"The depth of the complete state graph search is (\d+)", run.stdout)
    if not counts or not depth:
        raise RuntimeError("Expected final TLC state counts and depth")
    print(variant, prop, "loss detected" if loss else "pass", counts[-1][1], "states, depth", depth[1], flush=True)


if __name__ == "__main__":
    check(",".join(LOST))
    check(",".join(LOST), variant="fixed")
    for name, condition in LOST.items():
        check(name, condition)
