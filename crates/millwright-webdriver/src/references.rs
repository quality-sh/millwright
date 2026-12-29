use crate::{text, Fault, HashMap, Result, Value};
pub const ELEMENT: &str = "element-6066-11e4-a52e-4f735466cecf";
const SHADOW: &str = "shadow-6066-11e4-a52e-4f735466cecf";
const WINDOW: &str = "window-fcc6-11e5-b4f8-330a88ab9d7f";
const FRAME: &str = "frame-075b-4da1-b6ba-e579c2d3230a";

pub fn bind_context(value: &mut Value, token: &Value, id: &Value) {
    match value {
        Value::Array(items) => items.iter_mut().for_each(|v| bind_context(v, token, id)),
        Value::Object(fields) => {
            for (key, v) in fields {
                if matches!(key.as_str(), WINDOW | FRAME) && v == token {
                    *v = id.clone()
                } else {
                    bind_context(v, token, id)
                }
            }
        }
        _ => (),
    }
}

pub fn validate(v: &Value) -> Result<()> {
    match v {
        Value::Array(items) => items.iter().try_for_each(validate),
        Value::Object(fields) => fields.iter().try_for_each(|(k, v)| {
            if matches!(k.as_str(), ELEMENT | SHADOW | WINDOW | FRAME) {
                text(v)?;
            }
            validate(v)
        }),
        _ => Ok(()),
    }
}

struct Owner {
    handle: String,
    frames: Vec<String>,
    shadow: bool,
}

#[derive(Default)]
pub struct References(std::sync::Mutex<Registry>);
#[derive(Default)]
struct Registry {
    owners: HashMap<String, Owner>,
    order: std::collections::VecDeque<String>,
}
impl References {
    pub fn navigated(&self, handle: &str) {
        let mut refs = self.0.lock().unwrap();
        let Registry { owners, order } = &mut *refs;
        let mut count = 0;
        order.retain(|id| {
            if owners.get(id).is_none_or(|owner| owner.handle != handle) {
                return true;
            }
            count += 1;
            if count > 4096 {
                owners.remove(id);
                return false;
            }
            true
        });
    }
    pub fn closed(&self, handle: &str) {
        let mut refs = self.0.lock().unwrap();
        let Registry { owners, order } = &mut *refs;
        owners.retain(|_, v| v.handle != handle);
        order.retain(|id| owners.contains_key(id));
    }
    pub fn result(&self, handle: &str, frames: &[String], reply: &Value) -> Result {
        if let Some(code) = reply["error"].as_str() {
            if let Some(id) = reply["missing"].as_str() {
                let live = self.0.lock().unwrap();
                if let Some(owner) = live.owners.get(id) {
                    if owner.handle == handle
                        && owner.frames == frames
                        && owner.shadow == (code == "no such shadow root")
                    {
                        return Err(Fault::new(if owner.shadow {
                            "detached shadow root"
                        } else {
                            "stale element reference"
                        }));
                    }
                }
            }
            return Err(Fault::detail(
                code,
                reply["message"].as_str().unwrap_or(code),
            ));
        }
        if let Some(issued) = reply["issued"].as_array() {
            let mut refs = self.0.lock().unwrap();
            for entry in issued {
                let key = text(&entry[0])?.to_owned();
                if !refs.owners.contains_key(&key) {
                    refs.order.push_front(key.clone());
                }
                if refs.order.len() > 16384 {
                    if let Some(old) = refs.order.pop_back() {
                        refs.owners.remove(&old);
                    }
                }
                refs.owners.insert(
                    key,
                    Owner {
                        handle: handle.into(),
                        frames: frames.to_vec(),
                        shadow: entry[1] == true,
                    },
                );
            }
        }
        Ok(reply["value"].clone())
    }
}
