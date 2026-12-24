//! Node maintenance (#664, spec `2026-12-06-node-maintenance-design`): the
//! writes the node panel makes, and the drain's review.
//!
//! | Module | Purpose |
//! |---|---|
//! | `cordon` | `KubeClient::set_node_schedulable`: cordon and uncordon |
//! | `drain` | `KubeClient::drain`: cordon, evict through the Eviction API, follow each pod |
//! | `plan` | `KubeClient::drain_plan`: what a drain would do, every pod in its group |

mod cordon;
mod drain;
mod plan;

pub use cordon::{schedulable_patch, NodeWriteError};
pub use drain::{
    CordonStep, DrainEnd, DrainProgress, DrainStop, DrainTarget, DrainTiming, PodDrainState,
    PodProgress, PodRef, CONCURRENCY,
};
pub(crate) use plan::controller_of;
pub use plan::{
    drain_group, drain_pod, matching_budgets, node_pool, room, BudgetInfo, DrainGroup, DrainPlan,
    DrainPlanError, DrainPod, NodePool, PlanGap, PlanPart, PodOwner, Room, MIRROR_ANNOTATION,
    POOL_LABELS,
};
