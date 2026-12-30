#[cfg(test)]
use serde_json::json;
use serde_json::Value;
use std::collections::{HashMap, HashSet};
use std::sync::Arc;

#[derive(Default)]
pub struct State {
    pub(crate) attaching: HashSet<String>,
    pub(crate) initialized: HashSet<String>,
    pub(crate) sources: HashMap<String, String>,
    pub(crate) loaders: HashMap<String, String>,
    pub(crate) closed: Vec<String>,
    pub(crate) interactive: HashSet<String>,

    pub(crate) rules: HashMap<String, Value>,
    pub(crate) top: HashMap<String, String>,
    pub(crate) children: HashMap<(String, String), String>,
    pub(crate) worlds: HashMap<(String, String), String>,
    documents: HashMap<String, String>,
    targets: indexmap::IndexMap<Arc<str>, Arc<str>>,
    pub dialogs: HashMap<String, Value>,
    pub loading: HashMap<String, String>,
}

impl State {
    pub fn claim(&mut self, id: &str, slot: &str) {
        self.targets.insert(id.into(), slot.into());
    }
    pub fn owner(&self, target: &str) -> Option<&str> {
        self.targets.get(target).map(AsRef::as_ref)
    }
    pub(crate) fn event_route(&self, target: &str) -> Option<(Arc<str>, Arc<str>)> {
        self.targets
            .get_key_value(target)
            .map(|(id, owner)| (id.clone(), owner.clone()))
    }
    pub(crate) fn popup_rules(&self, opener: &str) -> Option<Value> {
        self.rules.get(self.owner(opener)?).cloned()
    }
    pub(crate) fn root<'a>(&'a self, mut sid: &'a str) -> &'a str {
        while let Some(((parent, _), _)) = self
            .children
            .iter()
            .find(|(_, child)| child.as_str() == sid)
        {
            sid = parent;
        }
        sid
    }
    fn prune(&mut self, sid: &str) {
        let mut pending = vec![sid.to_owned()];
        while let Some(s) = pending.pop() {
            self.children.retain(|(parent, _), child| {
                if parent == &s {
                    pending.push(child.clone());
                }
                parent != &s && child != &s
            });
            self.worlds.retain(|(session, _), _| session != &s);
            self.dialogs.remove(&s);
            self.finish(&s);
            self.top.remove(&s);
            self.attaching.remove(&s);
            self.initialized.remove(&s);
            self.sources.remove(&s);
            self.loaders.remove(&s);
            self.interactive.remove(&s);
            self.closed.push(s);
        }
    }
    pub fn event(&mut self, method: &str, sid: &str, p: &Value) {
        self.closed.clear();
        match method {
            "Target.attachedToTarget" if p["targetInfo"]["type"] == "iframe" => {
                if let (Some(frame), Some(child)) = (
                    p["targetInfo"]["targetId"].as_str(),
                    p["sessionId"].as_str(),
                ) {
                    if let Some(old) = self
                        .children
                        .insert((sid.into(), frame.into()), child.into())
                    {
                        if old != child {
                            self.prune(&old);
                        }
                    }
                    self.top.insert(child.into(), frame.into());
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
                        if self.owner(h).is_none() {
                            let owner = t["openerId"]
                                .as_str()
                                .and_then(|id| self.owner(id))
                                .unwrap_or(c)
                                .into();
                            self.targets.insert(h.into(), owner);
                        }
                    }
                }
            }
            "Target.targetDestroyed" | "Target.targetCrashed" => {
                if let Some(id) = p["targetId"].as_str() {
                    self.targets.shift_remove(id);
                }
                let sessions: Vec<_> = self
                    .top
                    .iter()
                    .filter(|(_, id)| p["targetId"] == **id)
                    .map(|(s, _)| s.clone())
                    .collect();
                for session in sessions {
                    self.prune(&session)
                }
            }
            "Page.javascriptDialogOpening" => {
                self.dialogs.insert(sid.into(), p.clone());
            }
            "Page.javascriptDialogClosed" => {
                self.dialogs.remove(sid);
            }
            "Target.detachedFromTarget" => {
                if let Some(s) = p["sessionId"].as_str() {
                    self.prune(s);
                }
            }
            "Inspector.detached" | "Inspector.targetCrashed" => self.prune(sid),
            "Page.domContentEventFired" => {
                self.interactive.insert(sid.into());
            }
            "Page.frameNavigated" if p["frame"]["parentId"].is_null() => {
                if let Some(id) = p["frame"]["id"].as_str() {
                    self.top.insert(sid.into(), id.into());
                    if let Some(loader) = p["frame"]["loaderId"].as_str() {
                        self.loaders.insert(sid.into(), loader.into());
                    }
                }
            }
            "Network.requestWillBeSent" if p["type"] == "Document" && self.is_top(sid, p) => {
                if let Some(id) = p["requestId"].as_str() {
                    self.documents.insert(sid.into(), id.into());
                }
            }
            "Page.frameRequestedNavigation" if p["disposition"] != "currentTab" => (),
            "Page.frameRequestedNavigation" | "Page.frameStartedLoading" if self.is_top(sid, p) => {
                self.interactive.remove(sid);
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
            .filter(|(_, c)| c.as_ref() == context)
            .map(|(h, _)| h.to_string())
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

#[test]
fn nested_detach_prunes_descendants() {
    for event in [
        "Target.detachedFromTarget",
        "Target.targetDestroyed",
        "Target.targetCrashed",
    ] {
        let mut s = State::default();
        for (parent, child) in [("root", "a"), ("a", "b")] {
            s.event(
                "Target.attachedToTarget",
                parent,
                &json!({"sessionId":child,"targetInfo":{"type":"iframe","targetId":child}}),
            );
            s.event(
                "Page.javascriptDialogOpening",
                child,
                &json!({"message":"hi"}),
            );
            s.event(
                "Runtime.executionContextCreated",
                child,
                &json!({"context":{"uniqueId":"w","auxData":{"frameId":child,"isDefault":true}}}),
            );
        }
        s.event(event, "root", &json!({"sessionId":"a","targetId":"a"}));
        assert!(s.children.is_empty() && s.dialogs.is_empty() && s.worlds.is_empty());
    }
}
