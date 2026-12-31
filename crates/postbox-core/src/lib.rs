//! Pure, explicit state-machine core for Postbox.
//!
//! Every thread lifecycle state, principal trust tier, subscription delivery
//! mode, and transition rule lives here as closed enums verified against
//! `formal/thread-engine/postbox.qnt`.

pub mod address;
pub mod machine;
pub mod rpc;
pub mod text;

pub use machine::{
    apply, ApprovalState, Command, Config, DeliveryEvent, DeliveryKind, Principal, SubMode,
    Target, ThreadRecord, ThreadState, TransitionError, TransitionOutcome,
};
