//! What a rollback does to the override mark of the resources editor (#650,
//! spec §6). The mark is never written by a rollback: it applies while the
//! cluster's values equal the ones CubeLite set (`active_override`), so a
//! rollback can make it stop applying, or apply again. Pure.

use super::{OverrideChange, OverrideEdit, OverrideField};
use crate::limits::types::{same_value, FIELDS};
use crate::limits::{active_override, parse_mark, ResourceField, ResourceName, ResourceTexts};
use crate::resources::TemplateContainerInfo;

/// What moving the Deployment from the containers of `from` to those of `to`
/// does to the mark in `annotation`: `None` when it applies with both or with
/// neither (no mark, a foreign one, one already stale on both sides).
pub fn override_change(
    annotation: Option<&str>,
    from: &[TemplateContainerInfo],
    to: &[TemplateContainerInfo],
) -> Option<OverrideChange> {
    let before = active_override(annotation, from).is_some();
    let after = active_override(annotation, to).is_some();
    if before == after {
        return None;
    }
    let mark = parse_mark(annotation)?;
    let texts = |list: &[TemplateContainerInfo], name: &str| {
        list.iter()
            .find(|c| c.name == name)
            .map(|c| ResourceTexts::from(&c.resources))
            .unwrap_or_default()
    };
    let mut fields = Vec::new();
    for listed in &mark.containers {
        // A container the `to` template does not have has no value to go back to.
        if !to.iter().any(|c| c.name == listed.name) {
            continue;
        }
        let (was, will) = (texts(from, &listed.name), texts(to, &listed.name));
        for (resource, field) in FIELDS {
            let original = listed.original.get(resource, field);
            let applied = listed.applied.get(resource, field);
            // A value CubeLite left alone is not one it "had raised".
            if same_value(resource, original, applied) {
                continue;
            }
            let value = will.get(resource, field);
            if same_value(resource, was.get(resource, field), value) {
                continue;
            }
            fields.push(OverrideField {
                container: listed.name.clone(),
                resource,
                field,
                value: value.map(str::to_string),
                edit: edit_of(resource, field, &listed.original, &listed.applied),
            });
        }
    }
    Some(OverrideChange {
        applies: after,
        fields,
    })
}

/// What CubeLite did to one value, from the mark's original to what it applied.
fn edit_of(
    resource: ResourceName,
    field: ResourceField,
    original: &ResourceTexts,
    applied: &ResourceTexts,
) -> OverrideEdit {
    let amount = |t: &ResourceTexts| t.get(resource, field).map(|v| resource.parse(v));
    match (amount(original), amount(applied)) {
        (None, Some(_)) => OverrideEdit::Set,
        (Some(_), None) => OverrideEdit::Removed,
        (Some(Some(a)), Some(Some(b))) if b > a => OverrideEdit::Raised,
        (Some(Some(a)), Some(Some(b))) if b < a => OverrideEdit::Lowered,
        _ => OverrideEdit::Changed,
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::limits::PairText;
    use crate::resources::{ContainerResourcesInfo, QuantityInfo, ResourcePairInfo};

    fn quantity(text: Option<&str>) -> Option<QuantityInfo> {
        text.map(|t| QuantityInfo {
            text: t.to_string(),
            amount: None,
        })
    }

    /// A container with a CPU request and a memory limit.
    fn container(
        name: &str,
        cpu_request: Option<&str>,
        memory_limit: Option<&str>,
    ) -> TemplateContainerInfo {
        TemplateContainerInfo {
            name: name.to_string(),
            image: None,
            sidecar: false,
            resources: ContainerResourcesInfo {
                cpu: ResourcePairInfo {
                    request: quantity(cpu_request),
                    limit: None,
                },
                memory: ResourcePairInfo {
                    request: None,
                    limit: quantity(memory_limit),
                },
            },
        }
    }

    fn texts(cpu_request: Option<&str>, memory_limit: Option<&str>) -> serde_json::Value {
        serde_json::json!({
            "cpu": { "request": cpu_request, "limit": null },
            "memory": { "request": null, "limit": memory_limit },
        })
    }

    /// CubeLite raised api's memory limit from 512Mi to 768Mi.
    fn mark() -> String {
        serde_json::json!({ "v": 1, "at": "2026-12-01T10:00:00Z", "containers": {
            "api": {
                "original": texts(Some("250m"), Some("512Mi")),
                "applied": texts(Some("250m"), Some("768Mi")),
            }
        } })
        .to_string()
    }

    fn memory_limit(value: Option<&str>, edit: OverrideEdit) -> OverrideField {
        OverrideField {
            container: "api".into(),
            resource: ResourceName::Memory,
            field: ResourceField::Limit,
            value: value.map(str::to_string),
            edit,
        }
    }

    #[test]
    fn going_back_to_the_values_before_the_override_stops_the_mark() {
        let now = [container("api", Some("250m"), Some("768Mi"))];
        let revision = [container("api", Some("250m"), Some("512Mi"))];
        assert_eq!(
            override_change(Some(&mark()), &now, &revision),
            Some(OverrideChange {
                applies: false,
                fields: vec![memory_limit(Some("512Mi"), OverrideEdit::Raised)],
            })
        );
    }

    #[test]
    fn going_back_to_the_values_cubelite_set_makes_the_mark_apply_again() {
        let now = [container("api", Some("250m"), Some("512Mi"))];
        // The same amount written another way still is the value CubeLite set.
        let revision = [container("api", Some("0.25"), Some("768Mi"))];
        assert_eq!(
            override_change(Some(&mark()), &now, &revision),
            Some(OverrideChange {
                applies: true,
                fields: vec![memory_limit(Some("768Mi"), OverrideEdit::Raised)],
            })
        );
    }

    #[test]
    fn nothing_when_the_mark_applies_on_both_sides_or_on_neither() {
        let marked = [container("api", Some("250m"), Some("768Mi"))];
        let other = [container("api", Some("250m"), Some("1Gi"))];
        let gone = [container("web", Some("250m"), Some("512Mi"))];
        let mark = mark();
        assert_eq!(override_change(Some(&mark), &marked, &marked), None);
        assert_eq!(override_change(Some(&mark), &other, &gone), None);
        assert_eq!(override_change(None, &marked, &other), None);
        assert_eq!(override_change(Some("not a mark"), &marked, &other), None);
    }

    #[test]
    fn a_container_the_revision_does_not_have_names_no_value() {
        let now = [container("api", Some("250m"), Some("768Mi"))];
        let revision = [container("web", Some("250m"), Some("512Mi"))];
        assert_eq!(
            override_change(Some(&mark()), &now, &revision),
            Some(OverrideChange {
                applies: false,
                fields: vec![],
            })
        );
    }

    #[test]
    fn a_value_cubelite_left_alone_stops_the_mark_without_a_field() {
        let now = [container("api", Some("250m"), Some("768Mi"))];
        let revision = [container("api", Some("100m"), Some("768Mi"))];
        assert_eq!(
            override_change(Some(&mark()), &now, &revision),
            Some(OverrideChange {
                applies: false,
                fields: vec![],
            })
        );
    }

    #[test]
    fn each_edit_says_what_cubelite_did_to_the_value() {
        let pair = |request: Option<&str>| PairText {
            request: request.map(str::to_string),
            limit: None,
        };
        let cases = [
            (Some("250m"), Some("500m"), OverrideEdit::Raised),
            (Some("1"), Some("500m"), OverrideEdit::Lowered),
            (None, Some("500m"), OverrideEdit::Set),
            (Some("500m"), None, OverrideEdit::Removed),
            (Some("lots"), Some("more"), OverrideEdit::Changed),
        ];
        for (original, applied, edit) in cases {
            let original = ResourceTexts {
                cpu: pair(original),
                ..ResourceTexts::default()
            };
            let applied = ResourceTexts {
                cpu: pair(applied),
                ..ResourceTexts::default()
            };
            assert_eq!(
                edit_of(
                    ResourceName::Cpu,
                    ResourceField::Request,
                    &original,
                    &applied
                ),
                edit,
                "{original:?} -> {applied:?}"
            );
        }
    }
}
