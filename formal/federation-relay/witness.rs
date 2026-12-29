//! Verify the final ITF state, not just the witness label in the metadata.
use super::{Step, num, tag};

pub fn reached(name: &str, t: &Step<'_>) -> bool {
    let life = tag(&t.s["life"]);
    let link = tag(&t.s["link"]);
    let wire = tag(&t.s["wire"]);
    let flight = tag(&t.s["route"]) == "InFlight";
    let post = t.op == "Finish";
    match name.strip_prefix("witness").unwrap() {
        "Redirect" => post && t.fixture() == "Return" && t.arg == 302,
        "SendRedirect" => post && t.fixture() == "OutSend" && t.arg == 302,
        "AskRedirect" => {
            post && t.fixture() == "OutAsk" && tag(&t.pre["life"]) == "Waiting" && t.arg == 302
        }
        "ExpiredRepeat" => t.op == "RepeatAsk" && life == "Timeout",
        "Busy" => t.op == "Begin" && t.http == 409,
        "Collision" => t.op == "Reserve" && flight,
        "Retry" => {
            t.op == "Begin"
                && flight
                && num(&t.s["attempts"]) == 2
                && tag(&t.pre["route"]) == "Pending"
        }
        "Missing" => t.op == "Begin" && t.http == 502,
        "Swap" => t.op == "Begin" && t.fixture() == "Pinned" && link == "Second" && wire == "First",
        "Captured" => t.op == "Connect" && wire == "First",
        "Reconnected" => t.op == "Begin" && t.fixture() == "Return" && wire == "Second",
        "Aborted" => t.op == "Abort" && t.inbound(),
        "Expired" => t.op == "Sweep" && life == "Timeout" && t.inbound(),
        "OverTTL" => t.op == "Sweep" && flight,
        "AckLost" => post && tag(&t.pre["job"]) == "Accepted" && t.arg == 503,
        "Replay" => t.op == "Receive" && t.http == 409,
        "Reload" => t.op == "Restart" && num(&t.s["remoteHead"]) == 1,
        "Send" => {
            post && tag(&t.pre["job"]) == "Accepted"
                && t.arg == 200
                && t.http == 200
                && num(&t.s["sent"]) == 1
        }
        "Inbox" => t.op == "Drain" && t.fixture() == "OutSend" && t.data == 1,
        "Filtered" => t.op == "Drain" && t.pre["queued"] == true && t.data == 0,
        "Early" => post && t.fixture() == "OutAsk" && life == "Replied" && t.arg == 503,
        "Resolution" => t.op == "Collect" && life == "Replied",
        "Timeout" => t.op == "Collect" && t.http == 504,
        "Offline" => t.op == "Begin" && t.http == 503,
        "Local" => t.op == "Answer" && t.fixture() == "Local" && t.http == 200,
        "Cycle" => t.op == "Reverse",
        "Cancel" => post && t.outbound() && life == "Cancelled",
        "Removed" => t.op == "Answer" && link == "Second" && life == "Offline" && t.outbound(),
        n => {
            post && t.inbound() && n.strip_prefix("Reply").unwrap().parse::<u64>().unwrap() == t.arg
        }
    }
}
