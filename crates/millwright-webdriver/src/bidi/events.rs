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
struct Subscription {
    contexts: Option<HashSet<String>>,
    events: HashSet<Event>,
}
#[derive(Default)]
pub struct Subscriptions {
    active: HashMap<String, Subscription>,
    pending: HashMap<(String, String), Value>,
}
impl Subscriptions {
    pub fn subscribe(&mut self, p: &Value, handles: &[String]) -> Result {
        let events = events(p)?;
        let contexts = p.get("contexts").map(strings).transpose()?;
        if contexts.iter().flatten().any(|id| !handles.contains(id)) {
            return Err(Fault::new("no such window"));
        }
        let id = Uuid::new_v4().to_string();
        self.active
            .insert(id.clone(), Subscription { contexts, events });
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
            if remove.iter().any(|e| {
                !self
                    .active
                    .values()
                    .any(|s| s.contexts == contexts && s.events.contains(e))
            }) {
                return Err(invalid());
            }
            self.active.retain(|_, s| {
                if s.contexts == contexts {
                    s.events.retain(|e| !remove.contains(e))
                }
                !s.events.is_empty()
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
                            if self.pending.len() >= 4096 {
                                self.pending.clear()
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
                        let mut params = self.pending.remove(&key)?;
                        if params["response"].is_null() {
                            return None;
                        }
                        params["response"]["bytesReceived"] = p["encodedDataLength"].clone();
                        params["timestamp"] = json!(now());
                        (Event::Completed, params)
                    }
                    "Network.loadingFailed" => {
                        self.pending.remove(&key);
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
impl Subscription {
    fn matches(&self, target: &str, event: Event) -> bool {
        self.events.contains(&event)
            && self
                .contexts
                .as_ref()
                .is_none_or(|contexts| contexts.contains(target))
    }
}
fn now() -> u64 {
    std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)
        .unwrap_or_default()
        .as_millis() as u64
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
        entry["text"] = json!(args
            .clone()
            .map(|arg| arg["value"]
                .as_str()
                .or(arg["description"].as_str())
                .unwrap_or_else(|| if arg["type"] == "undefined" {
                    "undefined"
                } else {
                    ""
                })
                .to_owned())
            .collect::<Vec<_>>()
            .join(" "));
        entry["args"] = Value::Array(
            args.map(|arg| {
                let mut v = json!({"type":arg.get("subtype").unwrap_or(&arg["type"])});
                if let Some(value) = arg
                    .get("value")
                    .or(arg.get("unserializableValue"))
                    .filter(|v| !v.is_null())
                {
                    v["value"] = value.clone()
                }
                v
            })
            .collect(),
        );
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
        "headers":headers(&r["headers"]),"cookies":[],"headersSize":0,"bodySize":r["postData"].as_str().map(str::len),
        "destination":"","initiatorType":p["initiator"]["type"],"timings":{"timeOrigin":time,"requestTime":0,
        "redirectStart":0,"redirectEnd":0,"fetchStart":0,"dnsStart":0,"dnsEnd":0,"connectStart":0,"connectEnd":0,
        "tlsStart":0,"requestStart":0,"responseStart":0,"responseEnd":0}}})
}
fn response(r: &Value) -> Value {
    json!({"url":r["url"],"status":r["status"],"statusText":r["statusText"],"protocol":r["protocol"],"mimeType":r["mimeType"],
        "fromCache":r["fromDiskCache"]==true||r["fromPrefetchCache"]==true,"headers":headers(&r["headers"]),
        "headersSize":null,"bodySize":null,"content":{"size":0}})
}
