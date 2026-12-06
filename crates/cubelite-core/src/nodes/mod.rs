//! Node maintenance (#664, spec `2026-12-06-node-maintenance-design`): the
//! writes the node panel makes.
//!
//! | Module | Purpose |
//! |---|---|
//! | `cordon` | `KubeClient::set_node_schedulable`: cordon and uncordon |

mod cordon;

pub use cordon::{schedulable_patch, NodeWriteError};
