use super::*;

#[derive(Default)]
pub struct State {
    targets: Vec<(String, String)>,
    pub dialogs: HashMap<String, Value>,
    pub loading: HashMap<String, String>,
}

impl State {
    pub fn claim(&mut self, id: &str, slot: &str) {
        if let Some((owner, _)) = self.targets.iter_mut().find(|(_, h)| h == id) {
            *owner = slot.to_owned();
        }
    }
    pub fn event(&mut self, method: &str, sid: &str, p: &Value) {
        match method {
            "Target.targetCreated" => {
                let t = &p["targetInfo"];
                if t["type"] == "page" {
                    if let (Some(c), Some(h)) =
                        (t["browserContextId"].as_str(), t["targetId"].as_str())
                    {
                        let owner = self
                            .targets
                            .iter()
                            .find(|(_, id)| t["openerId"] == *id)
                            .map_or(c, |(owner, _)| owner);
                        self.targets.push((owner.into(), h.into()));
                    }
                }
            }
            "Target.targetDestroyed" | "Target.targetCrashed" => {
                self.targets.retain(|(_, h)| p["targetId"] != *h)
            }
            "Page.javascriptDialogOpening" => {
                self.dialogs.insert(sid.into(), p.clone());
            }
            "Page.javascriptDialogClosed" => {
                self.dialogs.remove(sid);
            }
            "Target.detachedFromTarget" => {
                if let Some(s) = p["sessionId"].as_str() {
                    self.dialogs.remove(s);
                    self.loading.remove(s);
                }
            }
            "Page.frameRequestedNavigation" if p["disposition"] != "currentTab" => (),
            "Page.frameRequestedNavigation" | "Page.frameStartedLoading" => {
                if let Some(frame) = p["frameId"].as_str() {
                    self.loading
                        .entry(sid.into())
                        .or_insert_with(|| frame.into());
                }
            }
            "Page.frameStoppedLoading" | "Page.navigatedWithinDocument"
                if self.loading.get(sid).is_some_and(|f| p["frameId"] == *f) =>
            {
                self.loading.remove(sid);
            }
            _ => (),
        }
    }
    // @provenance rule: rule_mw_webdriver_windows
    pub fn handles(&self, context: &str) -> Vec<String> {
        self.targets
            .iter()
            .filter(|(c, _)| c == context)
            .map(|(_, h)| h.clone())
            .collect()
    }
}

pub fn behavior(v: &Value) -> Result<Value> {
    if v.is_null() {
        return Ok(json!("dismiss and notify"));
    }
    let valid = |v: &Value| {
        matches!(
            v.as_str(),
            Some("accept" | "dismiss" | "ignore" | "accept and notify" | "dismiss and notify")
        )
    };
    if valid(v)
        || v.as_object().is_some_and(|o| {
            o.iter().all(|(k, v)| {
                matches!(
                    k.as_str(),
                    "default" | "alert" | "confirm" | "beforeUnload" | "prompt" | "file"
                ) && valid(v)
            })
        })
    {
        Ok(v.clone())
    } else {
        Err(invalid())
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    // @provenance verification: property
    // @provenance rule: rule_mw_webdriver_windows
    fn concurrent_contexts() {
        let mut s = State::default();
        for j in 0..3 {
            for i in 0..64 {
                s.event("Target.targetCreated","",&json!({"targetInfo":{"type":"page","browserContextId":i.to_string(),"targetId":format!("{i}:{j}")}}));
            }
        }
        for i in (0..64).map(|x| x * 37 % 64) {
            assert_eq!(
                s.handles(&i.to_string()),
                [format!("{i}:0"), format!("{i}:1"), format!("{i}:2")]
            );
            for j in [1, 2, 0] {
                s.event(
                    if j == 2 {
                        "Target.targetCrashed"
                    } else {
                        "Target.targetDestroyed"
                    },
                    "",
                    &json!({"targetId":format!("{i}:{j}")}),
                );
            }
            assert!(s.handles(&i.to_string()).is_empty());
        }
        assert!(s.targets.is_empty());
    }
    #[test]
    fn dialogs_are_target_local() {
        let mut s = State::default();
        for id in ["a", "b"] {
            s.event("Page.javascriptDialogOpening", id, &json!({"message":id}));
        }
        s.event("Page.javascriptDialogClosed", "a", &Value::Null);
        assert_eq!(s.dialogs.len(), 1);
        assert_eq!(s.dialogs["b"]["message"], "b");
        s.event("Target.detachedFromTarget", "", &json!({"sessionId":"b"}));
        assert!(s.dialogs.is_empty());
        assert!(behavior(&json!("perhaps")).is_err());
    }
}
