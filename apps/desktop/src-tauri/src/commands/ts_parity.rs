//! Test helpers: the TypeScript types of `tauri.ts` read as text, to check
//! them against what the Rust types serialise to.

use std::collections::BTreeSet;

use serde::Serialize;
use serde_json::Value;

const TAURI_TS: &str = include_str!("../../../src/lib/tauri.ts");
/// The text of `export type <name> = ...;` in tauri.ts.
pub(crate) fn ts_type(name: &str) -> &'static str {
    let start = [
        format!("export type {name} ="),
        format!("export type {name}<"),
    ]
    .iter()
    .find_map(|head| TAURI_TS.find(head.as_str()))
    .unwrap_or_else(|| panic!("tauri.ts has no type {name}"));
    let rest = &TAURI_TS[start..];
    let mut depth = 0i32;
    for (i, ch) in rest.char_indices() {
        match ch {
            '{' => depth += 1,
            '}' => depth -= 1,
            ';' if depth == 0 => return &rest[..i],
            _ => {}
        }
    }
    panic!("type {name} does not end");
}

/// The field names of an object type.
pub(crate) fn ts_fields(name: &str) -> BTreeSet<String> {
    let text = ts_type(name);
    let open = text
        .find('{')
        .unwrap_or_else(|| panic!("{name} is not an object"));
    let body = &text[open + 1..text.rfind('}').unwrap_or(text.len())];
    body.split(['\n', ';'])
        .map(str::trim)
        .filter(|s| !(s.is_empty() || s.starts_with('/') || s.starts_with('*')))
        .filter_map(|s| {
            let field = s.split(':').next()?.trim().trim_end_matches('?');
            field
                .chars()
                .all(|c| c.is_ascii_alphanumeric() || c == '_')
                .then(|| field.to_string())
        })
        .collect()
}

/// The string literals of a union type.
pub(crate) fn ts_union(name: &str) -> BTreeSet<String> {
    ts_type(name)
        .split('"')
        .skip(1)
        .step_by(2)
        .map(str::to_string)
        .collect()
}

/// The keys a value serialises to.
pub(crate) fn keys<T: Serialize>(value: &T) -> BTreeSet<String> {
    match serde_json::to_value(value).expect("json") {
        Value::Object(map) => map.keys().cloned().collect(),
        other => panic!("not an object: {other}"),
    }
}

/// The names an enum's variants serialise to.
pub(crate) fn names<T: Serialize>(variants: &[T]) -> BTreeSet<String> {
    variants
        .iter()
        .map(|v| match serde_json::to_value(v).expect("json") {
            Value::String(s) => s,
            other => panic!("not a string: {other}"),
        })
        .collect()
}
