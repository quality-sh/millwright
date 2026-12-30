use std::{
    collections::{HashMap, VecDeque},
    sync::{Arc, Mutex as SyncMutex, Weak},
};
use tokio::sync::Notify;
#[derive(Clone, Copy, PartialEq, Eq, Debug)]
pub(super) enum CdpEvent {
    Loaded,
    Interactive,
    Ready,
    ChildLoaded,
    Dialog,
    DialogClosed,
    Closed,
    Destroyed,
    #[cfg(any(test, feature = "simulation"))]
    TraceEnd,
    #[cfg(any(test, feature = "simulation"))]
    CacheHit,
}
#[derive(Default)]
struct Inbox {
    queue: SyncMutex<VecDeque<CdpEvent>>,
    notify: Notify,
}
type Channels = Arc<SyncMutex<HashMap<String, Vec<Weak<Inbox>>>>>;
#[derive(Clone, Default)]
pub struct Events(Channels);
pub(super) struct Subscription {
    key: String,
    hub: Events,
    inbox: Arc<Inbox>,
}
impl Events {
    pub(super) fn subscribe(&self, id: &str) -> Subscription {
        let inbox = Arc::new(Inbox::default());
        self.0
            .lock()
            .unwrap()
            .entry(id.into())
            .or_default()
            .push(Arc::downgrade(&inbox));
        Subscription {
            key: id.into(),
            hub: self.clone(),
            inbox,
        }
    }
    pub(super) fn send(&self, id: &str, event: CdpEvent) {
        let channels = self.0.lock().unwrap();
        if let Some(list) = channels.get(id) {
            for target in list.iter().filter_map(Weak::upgrade) {
                let mut q = target.queue.lock().unwrap();
                if !q.contains(&event) {
                    q.push_back(event);
                    target.notify.notify_one();
                }
            }
        }
    }
    pub fn destroyed(&self, id: &str) {
        self.send(id, CdpEvent::Destroyed)
    }
}
impl Subscription {
    pub(super) fn try_recv(&self) -> Option<CdpEvent> {
        self.inbox.queue.lock().unwrap().pop_front()
    }
    pub(super) async fn recv(&self) -> CdpEvent {
        loop {
            if let Some(e) = self.try_recv() {
                return e;
            }
            self.inbox.notify.notified().await;
        }
    }
}
impl Drop for Subscription {
    fn drop(&mut self) {
        let mut map = self.hub.0.lock().unwrap();
        if let Some(list) = map.get_mut(&self.key) {
            list.retain(|w| !w.ptr_eq(&Arc::downgrade(&self.inbox)));
            if list.is_empty() {
                map.remove(&self.key);
            }
        }
    }
}
#[tokio::test(start_paused = true)]
async fn unrelated_flood_never_hides_detach() {
    let events = Events::default();
    let watch = events.subscribe("a");
    events.send("a", CdpEvent::Closed);
    for _ in 0..4096 {
        events.send("b", CdpEvent::Loaded);
    }
    assert_eq!(watch.recv().await, CdpEvent::Closed);
    drop(watch);
    assert!(events.0.lock().unwrap().is_empty());
}
