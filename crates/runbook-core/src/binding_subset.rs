//! Compare the authenticated rule projection only when the runner also
//! committed to every unprojected binding input under the same install key.
use runbook_model::function::{
    FunctionConnectionPin as Pin, FunctionConnectionPrivilege as Privilege,
};
use serde_json::Value;
use std::collections::{BTreeMap, BTreeSet};

fn rank(p: Privilege) -> u8 {
    match p {
        Privilege::Read => 0,
        Privilege::Write => 1,
        Privilege::Destructive => 2,
    }
}

#[derive(serde::Deserialize)]
#[serde(deny_unknown_fields)]
struct Policy {
    version: u8,
    max_requests: u32,
    max_requests_per_minute: Option<u32>,
    routes: Vec<Value>,
}
struct Rules<'a> {
    commitment: &'a str,
    hosts: BTreeSet<&'a str>,
    policy: Policy,
    routes: BTreeMap<String, (Value, BTreeMap<String, u64>)>,
    effect: u8,
}
fn rules<'a>(pin: &Pin, r: &'a Value) -> Option<Rules<'a>> {
    let d = &r["_comparison"];
    if d["version"] != 1
        || d["fingerprint"] != pin.fingerprint
        || d["connection_id"] != pin.connection_id
    {
        return None;
    }
    let commitment = d["remaining"].as_str()?;
    if commitment.len() != 64 || !commitment.bytes().all(|b| b.is_ascii_hexdigit()) {
        return None;
    }
    let hosts = r["hosts"]
        .as_array()?
        .iter()
        .map(Value::as_str)
        .collect::<Option<BTreeSet<_>>>()?;
    let mut policy: Policy = serde_json::from_value(r["request_policy"].clone()).ok()?;
    if hosts.is_empty()
        || !matches!(policy.version, 1 | 2)
        || policy.routes.is_empty()
        || !(1..=32).contains(&policy.max_requests)
        || policy
            .max_requests_per_minute
            .is_some_and(|v| !(1..=120).contains(&v))
    {
        return None;
    }
    let mut effect = 0;
    let mut routes = BTreeMap::new();
    for mut route in std::mem::take(&mut policy.routes) {
        let id = route["id"].as_str()?.to_owned();
        route["method"].as_str()?;
        route["path"].as_str()?;
        effect = effect.max(match route["effect"].as_str()? {
            "read" => 0,
            "write" => 1,
            "destructive" => 2,
            _ => return None,
        });
        let mut limits = BTreeMap::new();
        if let Some(raw) = route.as_object_mut()?.remove("ceilings") {
            for (pointer, n) in raw.as_object()? {
                let value = n.as_str()?.parse::<u64>().ok()?;
                if !pointer.starts_with('/') || value > i64::MAX as u64 {
                    return None;
                }
                limits.insert(pointer.clone(), value);
            }
        }
        if routes.insert(id, (route, limits)).is_some() {
            return None;
        }
    }
    if effect > rank(pin.privilege) || pin.permits_mutation != (effect > 0) {
        return None;
    }
    Some(Rules {
        commitment,
        hosts,
        policy,
        routes,
        effect,
    })
}
pub(crate) fn subset(old: &Pin, new: &Pin, a: Option<&Value>, b: Option<&Value>) -> bool {
    let (Some(a), Some(b)) = (a.and_then(|r| rules(old, r)), b.and_then(|r| rules(new, r))) else {
        return false;
    };
    old.connection_id == new.connection_id
        && a.commitment == b.commitment
        && b.hosts.is_subset(&a.hosts)
        && a.policy.version == b.policy.version
        && b.policy.max_requests <= a.policy.max_requests
        && b.policy.max_requests_per_minute.unwrap_or(u32::MAX)
            <= a.policy.max_requests_per_minute.unwrap_or(u32::MAX)
        && (old.privilege == new.privilege
            || (rank(new.privilege) < rank(old.privilege) && b.effect < a.effect))
        && b.routes.iter().all(|(id, (route, limits))| {
            a.routes.get(id).is_some_and(|(previous, ceilings)| {
                route == previous
                    && ceilings
                        .iter()
                        .all(|(key, n)| limits.get(key).is_some_and(|next| next <= n))
            })
        })
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;
    #[test]
    fn requires_complete_comparable_authority() {
        let old = Pin {
            connection_id: "c".into(),
            fingerprint: "a".repeat(64),
            privilege: Privilege::Write,
            permits_mutation: true,
        };
        let new = Pin {
            fingerprint: "b".repeat(64),
            ..old.clone()
        };
        let a = json!({"_comparison":{"version":1,"remaining":"e".repeat(64),"fingerprint":old.fingerprint,"connection_id":"c"},"hosts":["a","b"],"request_policy":{"version":2,"max_requests":5,"max_requests_per_minute":2,"routes":[{"id":"x","method":"POST","path":"/","effect":"write","ceilings":{"/n":"9007199254740993"},"receipt":{"provider_ref":["/id"]}}]}});
        let mut b = a.clone();
        b["_comparison"]["fingerprint"] = json!(new.fingerprint);
        b["hosts"] = json!(["a"]);
        b["request_policy"]["routes"][0]["ceilings"]["/n"] = json!("9007199254740992");
        assert!(subset(&old, &new, Some(&a), Some(&b)));
        assert!(!subset(&old, &new, None, Some(&b)));
        for (path, v) in [
            ("/_comparison/remaining", json!("f".repeat(64))),
            ("/request_policy/max_requests_per_minute", Value::Null),
            ("/request_policy/routes/0/receipt", Value::Null),
            (
                "/request_policy/routes/0/ceilings/~1n",
                json!("9007199254740994"),
            ),
            ("/request_policy/routes/0/effect", json!("read")),
        ] {
            let mut changed = b.clone();
            *changed.pointer_mut(path).unwrap() = v;
            assert!(!subset(&old, &new, Some(&a), Some(&changed)), "{path}");
        }
    }
}
