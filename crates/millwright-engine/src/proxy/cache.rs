use super::*;
use indexmap::IndexMap;
use std::sync::atomic::{AtomicU64, Ordering::Relaxed};

pub(super) const ENTRY_LIMIT: u64 = 10 * 1024 * 1024;
const CAPACITY: usize = 128 * 1024 * 1024;
type Slot = Arc<Mutex<Option<Entry>>>;
#[derive(Default)]
pub(super) struct Cache {
    slots: IndexMap<String, Slot>,
    sizes: HashMap<String, usize>,
    bytes: usize,
}
impl Cache {
    pub fn get(&self, key: &str) -> Option<&Slot> {
        self.slots.get(key)
    }
    #[cfg(test)]
    pub fn values(&self) -> impl Iterator<Item = &Slot> {
        self.slots.values()
    }
    pub fn remove(&mut self, key: &str) {
        self.slots.shift_remove(key);
        self.bytes -= self.sizes.remove(key).unwrap_or_default();
    }
    fn evict(&mut self) -> bool {
        let Some(key) = self
            .slots
            .iter()
            .find(|(_, slot)| Arc::strong_count(slot) == 1)
            .map(|(k, _)| k.clone())
        else {
            return false;
        };
        self.remove(&key);
        true
    }
    pub fn acquire(&mut self, key: &str, existing: bool) -> Option<Slot> {
        let slot = if let Some(slot) = self.slots.shift_remove(key) {
            slot
        } else {
            if existing || (self.slots.len() >= 4096 && !self.evict()) {
                return None;
            }
            Slot::default()
        };
        self.slots.insert(key.into(), slot.clone());
        Some(slot)
    }
    pub fn reserve(&mut self, key: &str, slot: &Slot, size: usize) -> bool {
        if !self.slots.get(key).is_some_and(|v| Arc::ptr_eq(v, slot)) || size > ENTRY_LIMIT as usize
        {
            return false;
        }
        self.bytes -= self.sizes.remove(key).unwrap_or_default();
        while self.bytes + size > CAPACITY {
            if !self.evict() {
                return false;
            }
        }
        self.bytes += size;
        self.sizes.insert(key.into(), size);
        true
    }
}
#[derive(Default)]
pub(super) struct Stats {
    pub hit: AtomicU64,
    pub miss: AtomicU64,
    pub bypass: AtomicU64,
    pub bytes_saved: AtomicU64,
}
impl Stats {
    pub fn snapshot(&self) -> Value {
        json!({"hit":self.hit.load(Relaxed),"miss":self.miss.load(Relaxed),"bypass":self.bypass.load(Relaxed),"bytes_saved":self.bytes_saved.load(Relaxed)})
    }
}
#[test]
fn eviction_preserves_the_most_recent_variant() {
    let mut cache = Cache::default();
    for i in 0..12 {
        let key = i.to_string();
        let slot = cache.acquire(&key, false).unwrap();
        assert!(cache.reserve(&key, &slot, ENTRY_LIMIT as usize));
    }
    drop(cache.acquire("0", true).unwrap());
    let slot = cache.acquire("new", false).unwrap();
    assert!(!cache.reserve("new", &slot, ENTRY_LIMIT as usize + 1));
    assert!(cache.reserve("new", &slot, ENTRY_LIMIT as usize));
    assert!(cache.get("0").is_some());
    assert!(cache.get("1").is_none());
    assert!(cache.bytes <= CAPACITY);
}
