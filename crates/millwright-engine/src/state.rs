#[cfg(test)]
use serde_json::json;
use serde_json::Value;
use std::collections::HashMap;

#[derive(Default)]
pub struct State {
    pub(crate) rules: HashMap<String, Value>,
    pub(crate) top: HashMap<String, String>,
    pub(crate) children: HashMap<(String, String), String>,
    pub(crate) worlds: HashMap<(String, String), String>,
    documents: HashMap<String, String>,
    targets: Vec<(String, String)>,
    pub dialogs: HashMap<String, Value>,
    pub loading: HashMap<String, String>,
}

impl State {
    pub fn claim(&mut self, id: &str, slot: &str) {
        if let Some((owner, _)) = self.targets.iter_mut().find(|(_, h)| h == id) {
            *owner = slot.to_owned();
        } else {
            self.targets.push((slot.into(), id.into()));
        }
    }
    pub(crate) fn popup_rules(&self, opener: &str) -> Option<Value> {
        let (owner, _) = self.targets.iter().find(|(_, id)| id == opener)?;
        self.rules.get(owner).cloned()
    }
    pub fn event(&mut self, method: &str, sid: &str, p: &Value) {
        match method {
            "Target.attachedToTarget" if p["targetInfo"]["type"] == "iframe" => {
                if let (Some(frame), Some(child)) = (
                    p["targetInfo"]["targetId"].as_str(),
                    p["sessionId"].as_str(),
                ) {
                    self.children
                        .insert((sid.into(), frame.into()), child.into());
                }
            }
            "Runtime.executionContextCreated" if p["context"]["auxData"]["isDefault"] == true => {
                let c = &p["context"];
                if let (Some(frame), Some(world)) =
                    (c["auxData"]["frameId"].as_str(), c["uniqueId"].as_str())
                {
                    self.worlds.insert((sid.into(), frame.into()), world.into());
                }
            }
            "Runtime.executionContextDestroyed" => self.worlds.retain(|(session, _), world| {
                session != sid || p["executionContextUniqueId"] != *world
            }),
            "Runtime.executionContextsCleared" => {
                self.worlds.retain(|(session, _), _| session != sid)
            }
            "Page.frameDetached" => self
                .worlds
                .retain(|(session, frame), _| session != sid || p["frameId"] != *frame),
            "Target.targetCreated" => {
                let t = &p["targetInfo"];
                if t["type"] == "page" {
                    if let (Some(c), Some(h)) =
                        (t["browserContextId"].as_str(), t["targetId"].as_str())
                    {
                        if self.targets.iter().any(|(_, id)| id == h) {
                            return;
                        }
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
                    self.children
                        .retain(|(parent, _), child| parent != s && child != s);
                    self.worlds.retain(|(session, _), _| session != s);
                    self.dialogs.remove(s);
                    self.loading.remove(s);
                    self.top.remove(s);
                    self.documents.remove(s);
                }
            }
            "Page.frameNavigated" if p["frame"]["parentId"].is_null() => {
                if let Some(id) = p["frame"]["id"].as_str() {
                    self.top.insert(sid.into(), id.into());
                }
            }
            "Network.requestWillBeSent" if p["type"] == "Document" && self.is_top(sid, p) => {
                if let Some(id) = p["requestId"].as_str() {
                    self.documents.insert(sid.into(), id.into());
                }
            }
            "Page.frameRequestedNavigation" if p["disposition"] != "currentTab" => (),
            "Page.frameRequestedNavigation" | "Page.frameStartedLoading" if self.is_top(sid, p) => {
                self.loading.insert(sid.into(), self.top[sid].clone());
            }
            "Page.loadEventFired" | "Page.stopLoading" => self.finish(sid),
            "Page.frameStoppedLoading"
            | "Page.navigatedWithinDocument"
            | "Page.frameClearedScheduledNavigation"
                if self.is_top(sid, p) =>
            {
                self.finish(sid)
            }
            "Network.loadingFailed"
                if p["type"] == "Document"
                    && (self.is_top(sid, p)
                        || self
                            .documents
                            .get(sid)
                            .is_some_and(|id| p["requestId"] == *id)) =>
            {
                self.finish(sid)
            }
            _ => (),
        }
    }
    pub(crate) fn is_top(&self, sid: &str, p: &Value) -> bool {
        self.top.get(sid).is_some_and(|id| p["frameId"] == *id)
    }
    fn finish(&mut self, sid: &str) {
        self.loading.remove(sid);
        self.documents.remove(sid);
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

#[cfg(test)]
mod tests {
    use super::{json, State, Value};
    #[test]
    fn abort_matches_document_request() {
        let mut s = State::default();
        s.event("Page.frameNavigated", "s", &json!({"frame":{"id":"top"}}));
        s.event("Page.frameStartedLoading", "s", &json!({"frameId":"top"}));
        for frame in ["top", "child"] {
            s.event(
                "Network.requestWillBeSent",
                "s",
                &json!({"type":"Document","frameId":frame,"requestId":frame}),
            );
        }
        for id in ["child", "top"] {
            s.event(
                "Network.loadingFailed",
                "s",
                &json!({"type":"Document","requestId":id}),
            );
            assert_eq!(s.loading.contains_key("s"), id == "child");
        }
    }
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
    }
}
#[test]
fn early_claim() {
    let mut s = State::default();
    s.claim("p", "slot");
    for _ in 0..2 {
        s.event(
            "Target.targetCreated",
            "",
            &json!({"targetInfo":{"type":"page","targetId":"p","browserContextId":"default"}}),
        );
    }
    assert_eq!(s.handles("slot"), ["p"]);
    assert!(s.handles("default").is_empty());
}
#[test]
fn top_frame_only() {
    let mut s = State::default();
    s.event("Page.frameNavigated", "a", &json!({"frame":{"id":"top"}}));
    s.event("Page.frameStartedLoading", "a", &json!({"frameId":"child"}));
    assert!(s.loading.is_empty());
    for end in [
        "Page.loadEventFired",
        "Page.frameStoppedLoading",
        "Page.navigatedWithinDocument",
        "Page.frameClearedScheduledNavigation",
        "Network.loadingFailed",
    ] {
        s.event("Page.frameStartedLoading", "a", &json!({"frameId":"top"}));
        assert!(s.loading.contains_key("a"));
        s.event(end, "a", &json!({"frameId":"top","type":"Document"}));
        assert!(s.loading.is_empty(), "{end}");
    }
}
