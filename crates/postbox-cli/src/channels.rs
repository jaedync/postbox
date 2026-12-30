//! `postbox channels import`: give a hub that already has threads its first channels.
//!
//! It writes to the local database, so only the owner of the file can run it. The hub can keep running.

use std::collections::BTreeMap;
use std::io::Read;
use std::path::Path;

use clap::Subcommand;
use postbox_core::Config;
use postbox_server::now_secs;
use postbox_store::channels::{ChannelState, Mover, clean_channel_name, clean_new_channel};
use postbox_store::{Store, StoreError};
use serde::{Deserialize, Serialize};

use crate::client::enforce_private_sqlite_permissions;

const MAX_PLAN_BYTES: u64 = 8 * 1024 * 1024;

#[derive(Subcommand)]
pub enum ChannelsCmd {
    /// Make channels and put threads in them, from a JSON plan on standard input.
    ///
    /// The plan is {"channels":[{"name":"infra","purpose":"..."}],"threads":{"<thread id>":"infra"}}.
    /// A channel that exists and a thread that has a channel stay as they are, so a second run changes nothing.
    Import {
        /// Write to the SQLite database in `--data-dir` as its file owner.
        #[arg(long, required = true)]
        local_db: bool,
    },
}

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
struct Plan {
    #[serde(default)]
    channels: Vec<PlannedChannel>,
    #[serde(default)]
    threads: BTreeMap<String, String>,
}

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
struct PlannedChannel {
    name: String,
    #[serde(default)]
    purpose: String,
}

#[derive(Debug, Default, PartialEq, Eq, Serialize)]
struct Imported {
    channels_made: usize,
    channels_kept: usize,
    threads_placed: usize,
    threads_kept: usize,
    /// Threads that the hub does not have, or that are in the trash.
    threads_missing: usize,
}

/// Check each channel and each place before the first write. A thread keeps its first channel, so a wrong name would stay.
fn check(store: &Store, plan: &Plan) -> Result<(), Box<dyn std::error::Error>> {
    let mut channels: BTreeMap<String, ChannelState> = store.list_channels()?.into_iter().map(|channel| (channel.name, channel.state)).collect();
    for channel in &plan.channels {
        channels.entry(clean_new_channel(&channel.name, &channel.purpose)?.0).or_insert(ChannelState::Open);
    }
    for (thread, channel) in &plan.threads {
        if channels.get(&clean_channel_name(channel)?) != Some(&ChannelState::Open) {
            return Err(format!("the plan puts thread {thread} in #{channel}, and there is no open channel with this name. Nothing was changed.").into());
        }
    }
    Ok(())
}

fn import(store: &mut Store, plan: &Plan, now: u64) -> Result<Imported, StoreError> {
    let mut done = Imported::default();
    for channel in &plan.channels {
        match store.create_channel(&channel.name, &channel.purpose, now) {
            Ok(_) => done.channels_made += 1,
            Err(StoreError::ChannelExists(_)) => done.channels_kept += 1,
            Err(error) => return Err(error),
        }
    }
    let placed: BTreeMap<_, _> = store.list_placements()?.into_iter().map(|place| (place.thread_id, place.channel)).collect();
    for (thread, channel) in &plan.threads {
        if placed.contains_key(thread) {
            done.threads_kept += 1;
            continue;
        }
        // An agent can give the thread a channel while this runs. The rule for an agent keeps that channel.
        match store.place_thread(thread, channel, Mover::Agent, now) {
            Ok(_) => done.threads_placed += 1,
            Err(StoreError::ThreadPlaced(_)) => done.threads_kept += 1,
            Err(StoreError::ThreadNotFound(_)) => done.threads_missing += 1,
            Err(error) => return Err(error),
        }
    }
    Ok(done)
}

pub fn run_channels_cmd(action: &ChannelsCmd, data_dir: &Path) -> Result<(), Box<dyn std::error::Error>> {
    let ChannelsCmd::Import { local_db: _ } = action;
    let mut raw = String::new();
    std::io::stdin().take(MAX_PLAN_BYTES + 1).read_to_string(&mut raw)?;
    if raw.len() as u64 > MAX_PLAN_BYTES {
        return Err(format!("the plan is larger than {MAX_PLAN_BYTES} bytes").into());
    }
    let plan: Plan = serde_json::from_str(&raw).map_err(|error| format!("the plan is not valid: {error}"))?;
    let db_path = data_dir.join("postbox.db");
    if !db_path.is_file() {
        return Err(format!("{} does not exist. Name the folder of the hub with --data-dir.", db_path.display()).into());
    }
    enforce_private_sqlite_permissions(&db_path)?;
    let mut store = Store::open(&db_path, Config::default())?;
    check(&store, &plan)?;
    let done = import(&mut store, &plan, now_secs())?;
    println!("{}", serde_json::to_string_pretty(&done)?);
    Ok(())
}
