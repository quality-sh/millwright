use millwright_engine::{browser::Observation, invalid, text, Fault, Result};
use serde_json::{json, Value};
use std::collections::{HashMap, HashSet};
use uuid::Uuid;

#[derive(Clone, Copy, Hash, Eq, PartialEq)]
enum Event {
    Log,
    Before,
    Completed,
}
impl Event {
    fn name(self) -> &'static str {
        match self {
            Self::Log => "log.entryAdded",
            Self::Before => "network.beforeRequestSent",
            Self::Completed => "network.responseCompleted",
        }
    }
}

fn strings(v: &Value) -> Result<HashSet<String>> {
    v.as_array()
        .filter(|a| !a.is_empty())
        .ok_or_else(invalid)?
        .iter()
        .map(|s| Ok(text(s)?.to_owned()))
        .collect()
}
fn events(p: &Value) -> Result<HashSet<Event>> {
    let mut selected = HashSet::new();
    for name in strings(&p["events"])? {
        match name.as_str() {
            "log" | "log.entryAdded" => {
                selected.insert(Event::Log);
            }
            "network" => selected.extend([Event::Before, Event::Completed]),
            "network.beforeRequestSent" => {
                selected.insert(Event::Before);
            }
            "network.responseCompleted" => {
                selected.insert(Event::Completed);
            }
            _ => return Err(invalid()),
        }
    }
    Ok(selected)
}
pub struct Subscription(HashMap<Event, Option<HashSet<String>>>);
impl Subscription {
    pub fn parse(p: &Value, handles: &[String]) -> Result<Self> {
        let events = events(p)?;
        let contexts = p.get("contexts").map(strings).transpose()?;
        if contexts.iter().flatten().any(|id| !handles.contains(id)) {
            return Err(Fault::new("no such window"));
        }
        Ok(Self(
            events
                .into_iter()
                .map(|event| (event, contexts.clone()))
                .collect(),
        ))
    }
    pub fn includes(&self, target: &str) -> bool {
        self.0.keys().any(|&e| self.matches(target, e))
    }
    fn matches(&self, target: &str, event: Event) -> bool {
        self.0
            .get(&event)
            .is_some_and(|scope| scope.as_ref().is_none_or(|ids| ids.contains(target)))
    }
}
#[derive(Default)]
pub struct Subscriptions {
    active: HashMap<String, Subscription>,
    pending: indexmap::IndexMap<(String, String), Value>,
}
impl Subscriptions {
    pub fn accepts(&self, target: &str, method: &str) -> bool {
        self.active.values().any(|s| match method {
            "Runtime.consoleAPICalled" | "Runtime.exceptionThrown" => s.matches(target, Event::Log),
            "Network.requestWillBeSent" => {
                s.matches(target, Event::Before) || s.matches(target, Event::Completed)
            }
            _ => s.matches(target, Event::Completed),
        })
    }
    #[cfg(test)]
    fn subscribe(&mut self, p: &Value, handles: &[String]) -> Result {
        self.insert(Subscription::parse(p, handles)?)
    }
    pub fn insert(&mut self, sub: Subscription) -> Result {
        if self.active.len() >= 128 {
            return Err(Fault::internal("Too many subscriptions"));
        }
        let id = Uuid::new_v4().to_string();
        self.active.insert(id.clone(), sub);
        Ok(json!({"subscription":id}))
    }
    pub fn unsubscribe(&mut self, p: &Value) -> Result {
        if let Some(ids) = p.get("subscriptions") {
            let ids = strings(ids)?;
            if ids.iter().any(|id| !self.active.contains_key(id)) {
                return Err(invalid());
            }
            self.active.retain(|id, _| !ids.contains(id));
        } else {
            let remove = events(p)?;
            let contexts = p.get("contexts").map(strings).transpose()?;
            for e in &remove {
                let mut scopes = self.active.values().filter_map(|s| s.0.get(e));
                let covered = match &contexts {
                    None => scopes.any(Option::is_none),
                    Some(ids) => ids
                        .iter()
                        .all(|id| scopes.clone().flatten().any(|set| set.contains(id))),
                };
                if !covered {
                    return Err(invalid());
                }
            }
            self.active.retain(|_, s| {
                s.0.retain(|event, scope| {
                    if !remove.contains(event) {
                        return true;
                    }
                    match (scope, &contexts) {
                        (None, None) => false,
                        (Some(set), Some(ids)) => {
                            set.retain(|id| !ids.contains(id));
                            !set.is_empty()
                        }
                        _ => true,
                    }
                });
                !s.0.is_empty()
            });
        }
        self.pending.retain(|(target, _), _| {
            self.active
                .values()
                .any(|s| s.matches(target, Event::Completed))
        });
        Ok(json!({}))
    }
    pub fn event(&mut self, observation: &Observation) -> Option<Value> {
        let target = &observation.target;
        let p = &observation.params;
        let wants = |e| self.active.values().any(|s| s.matches(target, e));
        let (kind, params) = match observation.method.as_str() {
            "Runtime.consoleAPICalled" | "Runtime.exceptionThrown" if wants(Event::Log) => {
                (Event::Log, log(target, p))
            }
            method if wants(Event::Before) || wants(Event::Completed) => {
                let key = (target.clone(), p["requestId"].as_str()?.to_owned());
                match method {
                    "Network.requestWillBeSent" => {
                        let params = request(target, p);
                        if wants(Event::Completed) {
                            self.pending.shift_remove(&key);
                            if self.pending.len() >= 4096 {
                                self.pending.shift_remove_index(0);
                            }
                            self.pending.insert(key, params.clone());
                        }
                        (Event::Before, params)
                    }
                    "Network.responseReceived" => {
                        let params = self.pending.get_mut(&key)?;
                        params["response"] = response(&p["response"]);
                        return None;
                    }
                    "Network.loadingFinished" => {
                        let mut params = self.pending.shift_remove(&key)?;
                        if params["response"].is_null() {
                            return None;
                        }
                        params["response"]["bytesReceived"] = p["encodedDataLength"].clone();
                        params["timestamp"] = json!(now());
                        (Event::Completed, params)
                    }
                    "Network.loadingFailed" => {
                        self.pending.shift_remove(&key);
                        return None;
                    }
                    _ => return None,
                }
            }
            _ => return None,
        };
        wants(kind).then(|| json!({"type":"event","method":kind.name(),"params":params}))
    }
}
fn now() -> u64 {
    std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)
        .unwrap_or_default()
        .as_millis() as u64
}
pub fn display(arg: &Value) -> String {
    if let Some(v) = arg.get("value") {
        return v
            .as_str()
            .map(str::to_owned)
            .unwrap_or_else(|| v.to_string());
    }
    arg["description"]
        .as_str()
        .or(arg["unserializableValue"].as_str())
        .or(arg["subtype"].as_str())
        .or(arg["type"].as_str())
        .unwrap_or_default()
        .to_owned()
}
pub fn primitive(arg: &Value) -> Value {
    let mut v = json!({"type":arg.get("subtype").unwrap_or(&arg["type"])});
    if let Some(value) = arg
        .get("value")
        .or(arg.get("unserializableValue"))
        .filter(|v| !v.is_null())
    {
        v["value"] = if v["type"] == "bigint" {
            json!(value.as_str().unwrap_or_default().trim_end_matches('n'))
        } else {
            value.clone()
        };
    }
    v
}
fn log(target: &str, p: &Value) -> Value {
    let mut entry = json!({"source":{"context":target,"realm":target},"timestamp":p["timestamp"].as_f64().unwrap_or_default() as u64});
    if let Some(details) = p.get("exceptionDetails") {
        entry["type"] = json!("javascript");
        entry["level"] = json!("error");
        entry["text"] = json!(details["exception"]["description"]
            .as_str()
            .or(details["text"].as_str()));
    } else {
        let method = p["type"].as_str().unwrap_or("log");
        let args = p["args"].as_array().into_iter().flatten();
        entry["type"] = json!("console");
        entry["method"] = json!(if method == "warning" { "warn" } else { method });
        entry["level"] = json!(match method {
            "warning" => "warn",
            "error" | "assert" => "error",
            "debug" => "debug",
            _ => "info",
        });
        entry["text"] = json!(args.clone().map(display).collect::<Vec<_>>().join(" "));
        entry["args"] = Value::Array(args.map(primitive).collect());
    }
    entry
}
fn headers(v: &Value) -> Vec<Value> {
    v.as_object()
        .into_iter()
        .flatten()
        .map(|(name, value)| json!({"name":name,"value":{"type":"string","value":value}}))
        .collect()
}
fn request(target: &str, p: &Value) -> Value {
    let r = &p["request"];
    let time = (p["wallTime"].as_f64().unwrap_or_default() * 1000.) as u64;
    let navigation = (p["type"] == "Document").then_some(&p["loaderId"]);
    json!({"context":target,"timestamp":time,"navigation":navigation,"isBlocked":false,"redirectCount":0,
        "initiator":{"type":p["initiator"]["type"]},"request":{"request":p["requestId"],"url":r["url"],"method":r["method"],
        "headers":headers(&r["headers"]),"cookies":[],"headersSize":0,"bodySize":r["postData"].as_str().map_or(0,str::len),
        "destination":"","initiatorType":p["initiator"]["type"],"timings":{"timeOrigin":time,"requestTime":0,
        "redirectStart":0,"redirectEnd":0,"fetchStart":0,"dnsStart":0,"dnsEnd":0,"connectStart":0,"connectEnd":0,
        "tlsStart":0,"requestStart":0,"responseStart":0,"responseEnd":0}}})
}
fn response(r: &Value) -> Value {
    json!({"url":r["url"],"status":r["status"],"statusText":r["statusText"],"protocol":r["protocol"],"mimeType":r["mimeType"],
        "fromCache":r["fromDiskCache"]==true||r["fromPrefetchCache"]==true,"headers":headers(&r["headers"]),
        "headersSize":0,"bodySize":0,"content":{"size":0}})
}

#[cfg(test)]
mod tests {
    use super::{log, request, response, Event, Subscriptions};
    use serde_json::json;

    #[test]
    fn console_and_network_wire_values() {
        let entry = log(
            "a",
            &json!({"args":[{"type":"boolean","value":false},{"type":"object","subtype":"null","value":null},{"type":"bigint","unserializableValue":"42n","description":"42n"}]}),
        );
        assert_eq!(entry["text"], "false null 42n");
        assert_eq!(entry["args"][2], json!({"type":"bigint","value":"42"}));
        assert_eq!(request("a", &json!({}))["request"]["bodySize"], 0);
        for field in ["headersSize", "bodySize"] {
            assert_eq!(response(&json!({}))[field], 0);
        }
    }

    #[test]
    fn remove_one_context_for_one_event() {
        let mut s = Subscriptions::default();
        s.subscribe(
            &json!({"contexts":["a","b"],"events":["network"]}),
            &["a".into(), "b".into()],
        )
        .unwrap();
        let remove = json!({"contexts":["a"],"events":["network.beforeRequestSent"]});
        s.unsubscribe(&remove).unwrap();
        assert!(s.unsubscribe(&remove).is_err());
        let sub = s.active.values().next().unwrap();
        assert!(!sub.matches("a", Event::Before));
        assert!(sub.matches("a", Event::Completed));
        assert!(sub.matches("b", Event::Before));
    }

    #[test]
    fn pending_overflow_evicts_only_the_oldest_request() {
        let mut s = Subscriptions::default();
        s.subscribe(&json!({"events":["network.responseCompleted"]}), &[])
            .unwrap();
        for i in 0..4096 {
            s.pending.insert(("a".into(), i.to_string()), json!({}));
        }
        s.event(&super::Observation {
            target: "a".into(),
            method: "Network.requestWillBeSent".into(),
            params: json!({"requestId":"new"}),
        });
        assert_eq!(s.pending.len(), 4096);
        assert!(!s.pending.contains_key(&("a".into(), "0".into())));
        assert!(s.pending.contains_key(&("a".into(), "1".into())));
        assert!(s.pending.contains_key(&("a".into(), "new".into())));
    }

    #[test]
    fn bounded_subscriptions() {
        let mut s = Subscriptions::default();
        let p = json!({"events":["log"]});
        for _ in 0..128 {
            s.subscribe(&p, &[]).unwrap();
        }
        assert!(s.subscribe(&p, &[]).is_err());
    }
}
