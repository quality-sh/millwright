use super::*;
use indexmap::IndexMap;
use std::sync::atomic::{AtomicU64, Ordering::Relaxed};

pub(super) const ENTRY_LIMIT: u64 = 10 * 1024 * 1024;
const CAPACITY: usize = 128 * 1024 * 1024;
#[derive(Debug, Clone, PartialEq, Eq, Hash)]
pub(super) struct CacheKey {
    pub method: Method,
    pub url: Url,
    pub encoding: Vec<HeaderValue>,
}

type Slot = Arc<Mutex<Option<Entry>>>;
#[derive(Default)]
pub(super) struct Cache {
    slots: IndexMap<CacheKey, Slot>,
    sizes: HashMap<CacheKey, usize>,
    bytes: usize,
}
impl Cache {
    pub fn get(&self, key: &CacheKey) -> Option<&Slot> {
        self.slots.get(key)
    }
    #[cfg(test)]
    pub fn values(&self) -> impl Iterator<Item = &Slot> {
        self.slots.values()
    }
    pub fn invalidate(&mut self, url: &Url) {
        let variants = self
            .slots
            .keys()
            .filter(|k| &k.url == url)
            .cloned()
            .collect::<Vec<_>>();
        for key in variants {
            self.remove(&key);
        }
    }
    pub fn remove(&mut self, key: &CacheKey) {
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
    pub fn acquire(&mut self, key: &CacheKey, existing: bool) -> Option<Slot> {
        let slot = if let Some(slot) = self.slots.shift_remove(key) {
            slot
        } else {
            if existing || (self.slots.len() >= 4096 && !self.evict()) {
                return None;
            }
            Slot::default()
        };
        self.slots.insert(key.clone(), slot.clone());
        Some(slot)
    }
    pub fn reserve(&mut self, key: &CacheKey, slot: &Slot, size: usize) -> bool {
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
        self.sizes.insert(key.clone(), size);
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
    let key = |i: u32| CacheKey {
        method: Method::GET,
        url: format!("https://fixture.invalid/{i}").parse().unwrap(),
        encoding: vec![],
    };
    let mut cache = Cache::default();
    for i in 0..12 {
        let key = key(i);
        let slot = cache.acquire(&key, false).unwrap();
        assert!(cache.reserve(&key, &slot, ENTRY_LIMIT as usize));
    }
    drop(cache.acquire(&key(0), true).unwrap());
    let slot = cache.acquire(&key(12), false).unwrap();
    assert!(!cache.reserve(&key(12), &slot, ENTRY_LIMIT as usize + 1));
    assert!(cache.reserve(&key(12), &slot, ENTRY_LIMIT as usize));
    assert!(cache.get(&key(0)).is_some());
    assert!(cache.get(&key(1)).is_none());
    assert!(cache.bytes <= CAPACITY);
}
