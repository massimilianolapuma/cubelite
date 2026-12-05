//! Two pod templates compared (spec §3.2, §7.1): the fields a person reads
//! first (image, environment, requests and limits, ports, command and
//! arguments) as rows, and every other difference as a unified YAML diff.
//! Pure: no cluster call.

use std::collections::BTreeMap;

use k8s_openapi::api::core::v1::{Container, ContainerPort, EnvVar, EnvVarSource};
use k8s_openapi::apimachinery::pkg::api::resource::Quantity;
use serde_yaml::{Mapping, Value};
use similar::{ChangeTag, TextDiff};

use super::{ChangeKind, ContainerRef, DiffHunk, DiffLine, DiffOp, FieldChange};

/// The label the ReplicaSet controller adds to a template; never part of the
/// Deployment's own template.
pub const TEMPLATE_HASH_LABEL: &str = "pod-template-hash";

/// Lines of context around each group of differences of a hunk.
const CONTEXT_LINES: usize = 3;

/// The keys of a container shown as rows, so left out of its YAML.
const ROW_KEYS: [&str; 6] = ["image", "env", "resources", "ports", "command", "args"];

/// The keys of a container that count as its probes in a summary.
const PROBE_KEYS: [&str; 3] = ["livenessProbe", "readinessProbe", "startupProbe"];

/// The two lists of containers of a pod spec: regular first, then init.
const CONTAINER_LISTS: [(&str, bool); 2] = [("containers", false), ("initContainers", true)];

/// What two templates differ in.
#[derive(Debug, Clone, Default, PartialEq, Eq)]
pub struct Compared {
    pub containers: Vec<ContainerRef>,
    pub changes: Vec<FieldChange>,
    pub hunks: Vec<DiffHunk>,
    /// Containers whose probes changed.
    pub probes: Vec<String>,
    /// See [`super::RevisionSummary::other_fields`].
    pub other_fields: u32,
}

/// Remove the `pod-template-hash` label from a pod template.
pub fn strip_template_hash(template: &mut Value) {
    if let Some(labels) = template
        .get_mut("metadata")
        .and_then(|m| m.get_mut("labels"))
        .and_then(Value::as_mapping_mut)
    {
        labels.shift_remove(TEMPLATE_HASH_LABEL);
    }
}

/// Compare `before` (left of the arrow) with `after`: both pod templates
/// (`spec.template` of a ReplicaSet) without `pod-template-hash`.
pub fn compare_templates(before: &Value, after: &Value) -> Compared {
    let mut out = Compared::default();
    let before_spec = before.get("spec");
    let after_spec = after.get("spec");

    for (list, init) in CONTAINER_LISTS {
        let old = containers(before_spec, list);
        let new = containers(after_spec, list);
        for name in union(
            new.iter().map(|(n, _)| n.as_str()),
            old.iter().map(|(n, _)| n.as_str()),
        ) {
            let b = old.iter().find(|(n, _)| *n == name).map(|(_, v)| *v);
            let a = new.iter().find(|(n, _)| *n == name).map(|(_, v)| *v);
            out.containers.push(ContainerRef {
                name: name.to_string(),
                init,
            });
            compare_container(&mut out, name, init, b, a);
            let path = format!("spec.template.spec.{list}[{name}]");
            let (b_rest, a_rest) = (b.map(without_rows), a.map(without_rows));
            if b_rest != a_rest {
                push_hunks(&mut out.hunks, &path, b_rest.as_ref(), a_rest.as_ref());
            }
            // A container in one template only is its row; its keys are not counted again.
            if let (Some(b_rest), Some(a_rest)) = (&b_rest, &a_rest) {
                let mut probes = false;
                for key in differing_keys(Some(b_rest), Some(a_rest)) {
                    if PROBE_KEYS.contains(&key.as_str()) {
                        probes = true;
                    } else {
                        out.other_fields += 1;
                    }
                }
                if probes {
                    out.probes.push(name.to_string());
                }
            }
        }
    }

    // The template's metadata: labels and annotations count one per key.
    let before_meta = before.get("metadata");
    let after_meta = after.get("metadata");
    for key in union_keys(before_meta, after_meta) {
        let (b, a) = (
            before_meta.and_then(|m| m.get(key.as_str())),
            after_meta.and_then(|m| m.get(key.as_str())),
        );
        if b == a {
            continue;
        }
        out.other_fields += if key == "labels" || key == "annotations" {
            u32::try_from(differing_keys(b, a).len())
                .unwrap_or(u32::MAX)
                .max(1)
        } else {
            1
        };
        push_hunks(
            &mut out.hunks,
            &format!("spec.template.metadata.{key}"),
            b,
            a,
        );
    }

    // The rest of the pod spec: one per key.
    for key in union_keys(before_spec, after_spec) {
        if CONTAINER_LISTS.iter().any(|(list, _)| *list == key) {
            continue;
        }
        let (b, a) = (
            before_spec.and_then(|m| m.get(key.as_str())),
            after_spec.and_then(|m| m.get(key.as_str())),
        );
        if b != a {
            out.other_fields += 1;
            push_hunks(&mut out.hunks, &format!("spec.template.spec.{key}"), b, a);
        }
    }

    // Anything else at the top of the template.
    for key in union_keys(Some(before), Some(after)) {
        if key == "metadata" || key == "spec" {
            continue;
        }
        let (b, a) = (before.get(key.as_str()), after.get(key.as_str()));
        if b != a {
            out.other_fields += 1;
            push_hunks(&mut out.hunks, &format!("spec.template.{key}"), b, a);
        }
    }

    // Hunks in path order: metadata, then the spec, as a YAML reads.
    out.hunks.sort_by_key(|h| path_rank(&h.path));
    out
}

/// Metadata first, then the containers, then the rest of the spec; stable within each.
fn path_rank(path: &str) -> u8 {
    if path.starts_with("spec.template.metadata.") {
        0
    } else if path.starts_with("spec.template.spec.containers[") {
        1
    } else if path.starts_with("spec.template.spec.initContainers[") {
        2
    } else {
        3
    }
}

/// The named containers of `list` in a pod spec, in template order.
fn containers<'a>(spec: Option<&'a Value>, list: &str) -> Vec<(String, &'a Value)> {
    spec.and_then(|s| s.get(list))
        .and_then(Value::as_sequence)
        .map(|items| {
            items
                .iter()
                .filter_map(|c| Some((c.get("name")?.as_str()?.to_string(), c)))
                .collect()
        })
        .unwrap_or_default()
}

/// `first`, then the names of `second` it does not have, without repeats.
fn union<'a>(
    first: impl Iterator<Item = &'a str>,
    second: impl Iterator<Item = &'a str>,
) -> Vec<&'a str> {
    let mut out: Vec<&str> = Vec::new();
    for name in first.chain(second) {
        if !out.contains(&name) {
            out.push(name);
        }
    }
    out
}

/// The keys of two mappings: the newer one's order, then the older one's own.
fn union_keys(before: Option<&Value>, after: Option<&Value>) -> Vec<String> {
    let keys = |v: Option<&Value>| -> Vec<String> {
        v.and_then(Value::as_mapping)
            .map(|m| m.keys().filter_map(key_text).collect())
            .unwrap_or_default()
    };
    let (b, a) = (keys(before), keys(after));
    union(a.iter().map(String::as_str), b.iter().map(String::as_str))
        .into_iter()
        .map(str::to_string)
        .collect()
}

fn key_text(key: &Value) -> Option<String> {
    match key {
        Value::String(s) => Some(s.clone()),
        other => serde_yaml::to_string(other)
            .ok()
            .map(|s| s.trim_end().to_string()),
    }
}

/// The keys whose values differ between two mappings (a value that is not a
/// mapping counts as one key).
fn differing_keys(before: Option<&Value>, after: Option<&Value>) -> Vec<String> {
    let is_map = |v: Option<&Value>| v.is_none_or(|v| v.is_mapping() || v.is_null());
    if !(is_map(before) && is_map(after)) {
        return vec![String::new()];
    }
    union_keys(before, after)
        .into_iter()
        .filter(|k| before.and_then(|m| m.get(k.as_str())) != after.and_then(|m| m.get(k.as_str())))
        .collect()
}

/// A container without the keys shown as rows.
fn without_rows(container: &Value) -> Value {
    let mut rest: Mapping = container.as_mapping().cloned().unwrap_or_default();
    for key in ROW_KEYS {
        rest.shift_remove(key);
    }
    Value::Mapping(rest)
}

/// The YAML of a value; empty for none.
fn yaml_text(value: Option<&Value>) -> String {
    value
        .and_then(|v| serde_yaml::to_string(v).ok())
        .unwrap_or_default()
}

/// The unified diff of the YAML of `before` and `after`, one hunk per group
/// of differences.
fn push_hunks(
    hunks: &mut Vec<DiffHunk>,
    path: &str,
    before: Option<&Value>,
    after: Option<&Value>,
) {
    let (old, new) = (yaml_text(before), yaml_text(after));
    let diff = TextDiff::from_lines(old.as_str(), new.as_str());
    for group in diff.grouped_ops(CONTEXT_LINES) {
        let lines = group
            .iter()
            .flat_map(|op| diff.iter_changes(op))
            .map(|change| DiffLine {
                op: match change.tag() {
                    ChangeTag::Equal => DiffOp::Context,
                    ChangeTag::Delete => DiffOp::Removed,
                    ChangeTag::Insert => DiffOp::Added,
                },
                text: change.value().trim_end_matches(['\n', '\r']).to_string(),
            })
            .collect();
        hunks.push(DiffHunk {
            path: path.to_string(),
            lines,
        });
    }
}

/// The rows of one container: a container in one template only is one row.
fn compare_container(
    out: &mut Compared,
    name: &str,
    init: bool,
    before: Option<&Value>,
    after: Option<&Value>,
) {
    let typed = |v: &Value| serde_yaml::from_value::<Container>(v.clone()).unwrap_or_default();
    let mut push = |kind: ChangeKind, label: String, b: Option<String>, a: Option<String>| {
        if b != a {
            out.changes.push(FieldChange {
                container: name.to_string(),
                init,
                kind,
                label,
                before: b,
                after: a,
            });
        }
    };
    let (b, a) = match (before.map(typed), after.map(typed)) {
        (Some(b), Some(a)) => (b, a),
        (b, a) => {
            push(
                ChangeKind::Container,
                "Container".into(),
                b.map(|c| c.image.unwrap_or_default()),
                a.map(|c| c.image.unwrap_or_default()),
            );
            return;
        }
    };

    push(
        ChangeKind::Image,
        "Image".into(),
        b.image.clone(),
        a.image.clone(),
    );

    let (b_env, a_env) = (env_texts(&b), env_texts(&a));
    for var in union(
        a_env.iter().map(|(n, _)| n.as_str()),
        b_env.iter().map(|(n, _)| n.as_str()),
    ) {
        let find =
            |list: &[(String, String)]| list.iter().find(|(n, _)| n == var).map(|(_, t)| t.clone());
        push(
            ChangeKind::Env,
            format!("Env {var}"),
            find(&b_env),
            find(&a_env),
        );
    }

    let (b_res, a_res) = (resource_texts(&b), resource_texts(&a));
    for (resource, field) in resource_rows(&b_res, &a_res) {
        let get = |m: &BTreeMap<(String, &'static str), String>| {
            m.get(&(resource.clone(), field)).cloned()
        };
        push(
            ChangeKind::Resources,
            format!("{} {field}", resource_word(&resource)),
            get(&b_res),
            get(&a_res),
        );
    }

    push(
        ChangeKind::Ports,
        "Ports".into(),
        ports_text(&b.ports),
        ports_text(&a.ports),
    );
    push(
        ChangeKind::Command,
        "Command".into(),
        words(&b.command),
        words(&a.command),
    );
    push(
        ChangeKind::Args,
        "Args".into(),
        words(&b.args),
        words(&a.args),
    );
}

/// Each variable's text, in template order; the first of a repeated name.
fn env_texts(c: &Container) -> Vec<(String, String)> {
    let mut out: Vec<(String, String)> = Vec::new();
    for var in c.env.iter().flatten() {
        if !out.iter().any(|(n, _)| *n == var.name) {
            out.push((var.name.clone(), env_text(var)));
        }
    }
    out
}

/// A variable's value, or for `valueFrom` where it is read from: never a value.
fn env_text(var: &EnvVar) -> String {
    match &var.value_from {
        Some(from) => reference(from),
        None => var.value.clone().unwrap_or_default(),
    }
}

fn reference(from: &EnvVarSource) -> String {
    let optional = |o: Option<bool>| if o == Some(true) { " (optional)" } else { "" };
    if let Some(s) = &from.secret_key_ref {
        return format!("secret {} · {}{}", s.name, s.key, optional(s.optional));
    }
    if let Some(c) = &from.config_map_key_ref {
        return format!("configmap {} · {}{}", c.name, c.key, optional(c.optional));
    }
    if let Some(f) = &from.field_ref {
        return format!("field {}", f.field_path);
    }
    if let Some(r) = &from.resource_field_ref {
        return match &r.container_name {
            Some(c) if !c.is_empty() => format!("resource {} of {c}", r.resource),
            _ => format!("resource {}", r.resource),
        };
    }
    "a reference".to_string()
}

/// Every request and limit as text, by (resource, "request" | "limit").
fn resource_texts(c: &Container) -> BTreeMap<(String, &'static str), String> {
    let mut out = BTreeMap::new();
    let Some(r) = &c.resources else {
        return out;
    };
    let mut add = |map: &Option<BTreeMap<String, Quantity>>, field: &'static str| {
        for (name, q) in map.iter().flatten() {
            out.insert((name.clone(), field), q.0.clone());
        }
    };
    add(&r.requests, "request");
    add(&r.limits, "limit");
    out
}

/// The (resource, field) pairs of either side: CPU, memory, then the others by
/// name; request before limit.
fn resource_rows(
    before: &BTreeMap<(String, &'static str), String>,
    after: &BTreeMap<(String, &'static str), String>,
) -> Vec<(String, &'static str)> {
    let mut names: Vec<String> = before
        .keys()
        .chain(after.keys())
        .map(|(n, _)| n.clone())
        .collect();
    names.sort_by_key(|n| (resource_rank(n), n.clone()));
    names.dedup();
    names
        .into_iter()
        .flat_map(|n| [(n.clone(), "request"), (n, "limit")])
        .collect()
}

fn resource_rank(name: &str) -> u8 {
    match name {
        "cpu" => 0,
        "memory" => 1,
        _ => 2,
    }
}

/// The resource's name at the start of a label.
fn resource_word(name: &str) -> String {
    match name {
        "cpu" => "CPU".to_string(),
        "memory" => "Memory".to_string(),
        other => {
            let mut chars = other.chars();
            match chars.next() {
                Some(first) => first.to_uppercase().chain(chars).collect(),
                None => String::new(),
            }
        }
    }
}

/// `http 8080/TCP, 9090/UDP`; none without ports.
fn ports_text(ports: &Option<Vec<ContainerPort>>) -> Option<String> {
    let ports = ports.as_ref().filter(|p| !p.is_empty())?;
    Some(
        ports
            .iter()
            .map(|p| {
                let protocol = p.protocol.as_deref().unwrap_or("TCP");
                match p.name.as_deref() {
                    Some(n) if !n.is_empty() => format!("{n} {}/{protocol}", p.container_port),
                    _ => format!("{}/{protocol}", p.container_port),
                }
            })
            .collect::<Vec<_>>()
            .join(", "),
    )
}

/// A command or its arguments as one line; a word with a space, a quote or
/// nothing in it is quoted. None when not set.
fn words(list: &Option<Vec<String>>) -> Option<String> {
    let list = list.as_ref()?;
    Some(
        list.iter()
            .map(|w| {
                if w.is_empty() || w.contains(|c: char| c.is_whitespace() || c == '"' || c == '\'')
                {
                    serde_json::to_string(w).unwrap_or_else(|_| w.clone())
                } else {
                    w.clone()
                }
            })
            .collect::<Vec<_>>()
            .join(" "),
    )
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::rollout::{ChangeKind, DiffLine, DiffOp};
    use serde_json::json;

    fn yaml(value: serde_json::Value) -> Value {
        serde_json::from_value(value).expect("yaml value")
    }

    /// A template with these containers and annotations.
    fn template(containers: serde_json::Value, annotations: serde_json::Value) -> Value {
        yaml(json!({
            "metadata": { "labels": { "app": "api" }, "annotations": annotations },
            "spec": { "containers": containers }
        }))
    }

    fn change(
        container: &str,
        kind: ChangeKind,
        label: &str,
        before: Option<&str>,
        after: Option<&str>,
    ) -> FieldChange {
        FieldChange {
            container: container.into(),
            init: false,
            kind,
            label: label.into(),
            before: before.map(str::to_string),
            after: after.map(str::to_string),
        }
    }

    #[test]
    fn same_template_has_no_differences() {
        let t = template(
            json!([{ "name": "api", "image": "ghcr.io/x/api:1" }]),
            json!({}),
        );
        let compared = compare_templates(&t, &t);
        assert_eq!(compared.changes, vec![]);
        assert_eq!(compared.hunks, vec![]);
        assert_eq!(compared.other_fields, 0);
        assert_eq!(
            compared.containers,
            vec![ContainerRef {
                name: "api".into(),
                init: false
            }]
        );
    }

    #[test]
    fn image_env_resources_ports_command_and_args_are_rows() {
        let before = template(
            json!([{
                "name": "api", "image": "ghcr.io/x/api:2.1.3",
                "command": ["/app"], "args": ["--port", "8080"],
                "ports": [{ "name": "http", "containerPort": 8080, "protocol": "TCP" }],
                "env": [
                    { "name": "LOG_LEVEL", "value": "debug" },
                    { "name": "GONE", "value": "x" },
                    { "name": "SAME", "value": "1" }
                ],
                "resources": { "requests": { "cpu": "250m" }, "limits": { "memory": "512Mi" } }
            }, { "name": "envoy", "image": "envoy:1.29" }]),
            json!({}),
        );
        let after = template(
            json!([{
                "name": "api", "image": "ghcr.io/x/api:2.1.5",
                "command": ["/app", "serve"], "args": ["--port", "9090"],
                "ports": [{ "name": "http", "containerPort": 9090, "protocol": "TCP" }],
                "env": [
                    { "name": "LOG_LEVEL", "value": "info" },
                    { "name": "SAME", "value": "1" },
                    { "name": "NEW_FLAG", "value": "true" }
                ],
                "resources": { "requests": { "cpu": "250m" }, "limits": { "memory": "768Mi" } }
            }, { "name": "envoy", "image": "envoy:1.29" }]),
            json!({}),
        );
        let compared = compare_templates(&before, &after);
        assert_eq!(
            compared.changes,
            vec![
                change(
                    "api",
                    ChangeKind::Image,
                    "Image",
                    Some("ghcr.io/x/api:2.1.3"),
                    Some("ghcr.io/x/api:2.1.5")
                ),
                change(
                    "api",
                    ChangeKind::Env,
                    "Env LOG_LEVEL",
                    Some("debug"),
                    Some("info")
                ),
                change("api", ChangeKind::Env, "Env NEW_FLAG", None, Some("true")),
                change("api", ChangeKind::Env, "Env GONE", Some("x"), None),
                change(
                    "api",
                    ChangeKind::Resources,
                    "Memory limit",
                    Some("512Mi"),
                    Some("768Mi")
                ),
                change(
                    "api",
                    ChangeKind::Ports,
                    "Ports",
                    Some("http 8080/TCP"),
                    Some("http 9090/TCP")
                ),
                change(
                    "api",
                    ChangeKind::Command,
                    "Command",
                    Some("/app"),
                    Some("/app serve")
                ),
                change(
                    "api",
                    ChangeKind::Args,
                    "Args",
                    Some("--port 8080"),
                    Some("--port 9090")
                ),
            ]
        );
        // The fields shown as rows are not repeated in the YAML.
        assert_eq!(compared.hunks, vec![]);
        assert_eq!(compared.other_fields, 0);
        assert_eq!(
            compared
                .containers
                .iter()
                .map(|c| c.name.as_str())
                .collect::<Vec<_>>(),
            ["api", "envoy"]
        );
    }

    #[test]
    fn value_from_reads_as_its_reference_never_a_value() {
        let env = |from: serde_json::Value| {
            template(
                json!([{ "name": "api", "image": "a", "env": [
                    { "name": "API_KEY", "valueFrom": from }
                ] }]),
                json!({}),
            )
        };
        let before =
            env(json!({ "secretKeyRef": { "name": "api-credentials", "key": "API_KEY" } }));
        let after = env(
            json!({ "configMapKeyRef": { "name": "cfg", "key": "api-key", "optional": true } }),
        );
        let compared = compare_templates(&before, &after);
        assert_eq!(
            compared.changes,
            vec![change(
                "api",
                ChangeKind::Env,
                "Env API_KEY",
                Some("secret api-credentials · API_KEY"),
                Some("configmap cfg · api-key (optional)")
            )]
        );
        let field = env(json!({ "fieldRef": { "fieldPath": "metadata.name" } }));
        let resource = env(json!({ "resourceFieldRef": { "resource": "limits.memory" } }));
        assert_eq!(
            compare_templates(&field, &resource).changes,
            vec![change(
                "api",
                ChangeKind::Env,
                "Env API_KEY",
                Some("field metadata.name"),
                Some("resource limits.memory")
            )]
        );
    }

    #[test]
    fn init_containers_and_a_container_in_one_template_only() {
        let before = yaml(json!({ "spec": {
            "initContainers": [{ "name": "migrate", "image": "migrate:1" }],
            "containers": [{ "name": "api", "image": "api:1" }, { "name": "old", "image": "old:1" }]
        } }));
        let after = yaml(json!({ "spec": {
            "initContainers": [{ "name": "migrate", "image": "migrate:2" }],
            "containers": [{ "name": "api", "image": "api:1" }, { "name": "new", "image": "new:1" }]
        } }));
        let compared = compare_templates(&before, &after);
        let mut init = change(
            "migrate",
            ChangeKind::Image,
            "Image",
            Some("migrate:1"),
            Some("migrate:2"),
        );
        init.init = true;
        assert_eq!(
            compared.changes,
            vec![
                change(
                    "new",
                    ChangeKind::Container,
                    "Container",
                    None,
                    Some("new:1")
                ),
                change(
                    "old",
                    ChangeKind::Container,
                    "Container",
                    Some("old:1"),
                    None
                ),
                init,
            ]
        );
        assert_eq!(
            compared.containers,
            vec![
                ContainerRef {
                    name: "api".into(),
                    init: false
                },
                ContainerRef {
                    name: "new".into(),
                    init: false
                },
                ContainerRef {
                    name: "old".into(),
                    init: false
                },
                ContainerRef {
                    name: "migrate".into(),
                    init: true
                },
            ]
        );
    }

    #[test]
    fn other_differences_are_yaml_hunks_by_path() {
        let before = template(
            json!([{ "name": "api", "image": "a", "readinessProbe": { "httpGet": { "path": "/ready", "port": 8080 } } }]),
            json!({ "prometheus.io/scrape": "false", "team": "core" }),
        );
        let after = template(
            json!([{ "name": "api", "image": "a", "readinessProbe": { "httpGet": { "path": "/healthz", "port": 8080 } } }]),
            json!({ "prometheus.io/scrape": "true", "team": "core" }),
        );
        let compared = compare_templates(&before, &after);
        assert_eq!(compared.changes, vec![]);
        assert_eq!(compared.probes, vec!["api".to_string()]);
        assert_eq!(compared.other_fields, 1);
        let line = |op, text: &str| DiffLine {
            op,
            text: text.to_string(),
        };
        assert_eq!(
            compared.hunks,
            vec![
                DiffHunk {
                    path: "spec.template.metadata.annotations".into(),
                    lines: vec![
                        line(DiffOp::Removed, "prometheus.io/scrape: 'false'"),
                        line(DiffOp::Added, "prometheus.io/scrape: 'true'"),
                        line(DiffOp::Context, "team: core"),
                    ],
                },
                DiffHunk {
                    path: "spec.template.spec.containers[api]".into(),
                    lines: vec![
                        line(DiffOp::Context, "name: api"),
                        line(DiffOp::Context, "readinessProbe:"),
                        line(DiffOp::Context, "  httpGet:"),
                        line(DiffOp::Removed, "    path: /ready"),
                        line(DiffOp::Added, "    path: /healthz"),
                        line(DiffOp::Context, "    port: 8080"),
                    ],
                },
            ]
        );
    }

    #[test]
    fn pod_spec_keys_count_one_field_each_and_labels_one_per_key() {
        let before = yaml(json!({
            "metadata": { "labels": { "app": "api", "tier": "web" } },
            "spec": { "containers": [{ "name": "api", "image": "a" }], "terminationGracePeriodSeconds": 30 }
        }));
        let after = yaml(json!({
            "metadata": { "labels": { "app": "api", "tier": "backend", "canary": "yes" } },
            "spec": {
                "containers": [{ "name": "api", "image": "a", "volumeMounts": [{ "name": "v", "mountPath": "/v" }] }],
                "terminationGracePeriodSeconds": 60,
                "volumes": [{ "name": "v", "emptyDir": {} }]
            }
        }));
        let compared = compare_templates(&before, &after);
        // Two labels, the grace period, the volumes, api's volume mounts.
        assert_eq!(compared.other_fields, 5);
        assert_eq!(
            compared
                .hunks
                .iter()
                .map(|h| h.path.as_str())
                .collect::<Vec<_>>(),
            [
                "spec.template.metadata.labels",
                "spec.template.spec.containers[api]",
                "spec.template.spec.terminationGracePeriodSeconds",
                "spec.template.spec.volumes",
            ]
        );
    }

    #[test]
    fn far_apart_differences_of_one_path_are_two_hunks_with_three_lines_of_context() {
        let annotations = |first: &str, last: &str| {
            let mut map = serde_json::Map::new();
            map.insert("a00".into(), json!(first));
            for i in 1..=10 {
                map.insert(format!("a{i:02}"), json!("same"));
            }
            map.insert("a11".into(), json!(last));
            serde_json::Value::Object(map)
        };
        let before = template(json!([]), annotations("x", "x"));
        let after = template(json!([]), annotations("y", "y"));
        let hunks = compare_templates(&before, &after).hunks;
        assert_eq!(hunks.len(), 2);
        assert!(hunks
            .iter()
            .all(|h| h.path == "spec.template.metadata.annotations"));
        assert_eq!(hunks[0].lines.len(), 2 + 3);
        assert_eq!(hunks[1].lines.len(), 3 + 2);
    }

    #[test]
    fn the_template_hash_is_stripped() {
        let mut t = yaml(json!({
            "metadata": { "labels": { "app": "api", "pod-template-hash": "5d8f7c9b4" } },
            "spec": { "containers": [] }
        }));
        strip_template_hash(&mut t);
        assert_eq!(
            t,
            yaml(
                json!({ "metadata": { "labels": { "app": "api" } }, "spec": { "containers": [] } })
            )
        );
    }
}
