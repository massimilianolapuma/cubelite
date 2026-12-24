//! What a caller believes a context means (#808): the server and the files it
//! came from. The kubeconfig can be edited between the moment the user acts
//! and the moment the client is made, so a client that will change a cluster
//! is made for what the user saw, or not at all
//! ([`crate::KubeClient::new_expecting`]).

use serde::{Deserialize, Serialize};

use crate::cluster_identity::{same_server, CA_UNREADABLE};

/// The parts of [`crate::ContextInfo`] that say which cluster a context means,
/// under the same names.
#[derive(Clone, Default, PartialEq, Eq, Serialize, Deserialize)]
pub struct ExpectedCluster {
    /// The API server URL, as the kubeconfig spells it.
    #[serde(default)]
    pub cluster_server: Option<String>,
    /// The file that defines the context.
    #[serde(default)]
    pub source: Option<String>,
    /// The file that supplies its cluster.
    #[serde(default)]
    pub cluster_source: Option<String>,
    /// The file that supplies its user.
    #[serde(default)]
    pub user_source: Option<String>,
    /// The digest of the CA its server is checked against
    /// ([`crate::ContextInfo::cluster_ca`]).
    #[serde(default)]
    pub cluster_ca: Option<String>,
    /// The rest of the connection ([`crate::ContextInfo::connection_mark`]).
    #[serde(default)]
    pub connection_mark: Option<String>,
}

/// No server in it: its URL can carry a password.
impl std::fmt::Debug for ExpectedCluster {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.write_str("ExpectedCluster(..)")
    }
}

/// How a context stopped meaning what a caller expected.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum Moved {
    /// It connects to another server.
    Server,
    /// To the same address, with a CA that cannot be read: it may be another
    /// server, and no client can be made for it either.
    CaUnreadable,
    /// To the same address, with another name to check, proxy or exec plugin:
    /// behind one address these can be all that names the cluster.
    Way,
    /// To the same server, with a context, a cluster or a user of another file.
    Files,
    /// No file defines it.
    Gone,
}

impl std::fmt::Display for Moved {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.write_str(match self {
            Moved::Server => "now means another server in the kubeconfig",
            Moved::CaUnreadable => {
                "has a certificate authority that cannot be read, in its file or in the kubeconfig"
            }
            Moved::Way => "now connects in another way in the kubeconfig",
            Moved::Files => "now comes from other kubeconfig files",
            Moved::Gone => "is no longer in the kubeconfig",
        })
    }
}

impl ExpectedCluster {
    /// How `now`, what the context resolves to, differs from this; `None` when
    /// it does not. A server spelled otherwise is the same one; one on another
    /// port is not, also on this computer: it can be another cluster, and so can
    /// one at the same address with another CA.
    pub fn moved(&self, now: &Self) -> Option<Moved> {
        if now.source.is_none() {
            return Some(Moved::Gone);
        }
        let server = |of: &Self| of.cluster_server.clone().unwrap_or_default();
        if !same_server(&server(self), &server(now)) {
            return Some(Moved::Server);
        }
        if now.cluster_ca.as_deref() == Some(CA_UNREADABLE) {
            return Some(Moved::CaUnreadable);
        }
        if self.cluster_ca != now.cluster_ca {
            return Some(Moved::Server);
        }
        if self.connection_mark.is_none() || self.connection_mark != now.connection_mark {
            return Some(Moved::Way);
        }
        let files = |of: &Self| {
            [
                of.source.clone(),
                of.cluster_source.clone(),
                of.user_source.clone(),
            ]
        };
        (files(self) != files(now)).then_some(Moved::Files)
    }
}
