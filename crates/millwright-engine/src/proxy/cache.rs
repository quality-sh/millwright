use super::{json, Arc, Entry, HashMap, HeaderValue, Method, SyncMutex, Url, Value};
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

pub(super) type Slot = Arc<tokio::sync::RwLock<Option<Entry>>>;
pub(super) struct Lease<'a> {
    cache: &'a SyncMutex<Cache>,
    key: &'a CacheKey,
    slot: Option<Slot>,
}
impl<'a> Lease<'a> {
    pub fn new(cache: &'a SyncMutex<Cache>, key: &'a CacheKey, slot: Slot) -> Self {
        Self {
            cache,
            key,
            slot: Some(slot),
        }
    }
    pub fn slot(&self) -> &Slot {
        self.slot.as_ref().unwrap()
    }
}
impl Drop for Lease<'_> {
    fn drop(&mut self) {
        let mut cache = self.cache.lock().unwrap();
        let slot = self.slot.take().unwrap();
        if Arc::strong_count(&slot) == 2
            && cache.get(self.key).is_some_and(|s| Arc::ptr_eq(s, &slot))
            && slot.try_read().is_ok_and(|v| v.is_none())
        {
            cache.remove(self.key);
        }
    }
}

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
    pub fn clear_size(&mut self, key: &CacheKey, slot: &Slot) {
        if self.get(key).is_some_and(|s| Arc::ptr_eq(s, slot)) {
            self.bytes -= self.sizes.remove(key).unwrap_or_default();
        }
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
    upstream: SyncMutex<UpstreamStats>,
}
#[derive(Default)]
struct UpstreamStats {
    times: std::collections::BTreeMap<u64, u64>,
    count: u64,
    throttled: u64,
    errors: u64,
}
impl UpstreamStats {
    fn percentile(&self, p: u64) -> u64 {
        let rank = (self.count * p).div_ceil(100);
        let mut total = 0;
        for (&ms, &n) in &self.times {
            total += n;
            if total >= rank {
                return ms;
            }
        }
        0
    }
}
impl Stats {
    pub fn observe(&self, ms: u64, code: u16) {
        let mut s = self.upstream.lock().unwrap();
        *s.times.entry(ms).or_default() += 1;
        s.count += 1;
        s.throttled += u64::from(code == 429);
        s.errors += u64::from((500..600).contains(&code));
    }
    pub fn snapshot(&self) -> Value {
        let s = self.upstream.lock().unwrap();
        json!({
            "hit":self.hit.load(Relaxed),"miss":self.miss.load(Relaxed),
            "bypass":self.bypass.load(Relaxed),"bytes_saved":self.bytes_saved.load(Relaxed),
            "upstream_ttfb_p50_ms":s.percentile(50),"upstream_ttfb_p95_ms":s.percentile(95),
            "status_429":s.throttled,"status_5xx":s.errors
        })
    }
}
#[test]
fn upstream_percentiles_and_status_classes() {
    let stats = Stats::default();
    assert_eq!(stats.snapshot()["upstream_ttfb_p95_ms"], 0);
    for ms in (1..=20).rev() {
        let code = match ms {
            1 => 429,
            2 => 500,
            3 => 599,
            4 => 499,
            _ => 200,
        };
        stats.observe(ms, code);
    }
    let snapshot = stats.snapshot();
    assert_eq!(snapshot["upstream_ttfb_p50_ms"], 10);
    assert_eq!(snapshot["upstream_ttfb_p95_ms"], 19);
    assert_eq!(snapshot["status_429"], 1);
    assert_eq!(snapshot["status_5xx"], 2);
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
#[tokio::test]
async fn stale_refetch_failure_releases_capacity_and_slot() {
    let cache = SyncMutex::new(Cache::default());
    let key = CacheKey {
        method: Method::GET,
        url: "https://fixture.invalid/a.js".parse().unwrap(),
        encoding: vec![],
    };
    let slot = cache.lock().unwrap().acquire(&key, false).unwrap();
    let lease = Lease::new(&cache, &key, slot);
    let slot = lease.slot();
    assert!(cache.lock().unwrap().reserve(&key, slot, 512));
    let read = slot.read().await;
    assert!(slot.try_read().is_ok());
    drop(read);
    cache.lock().unwrap().clear_size(&key, slot);
    assert_eq!(cache.lock().unwrap().bytes, 0);
    drop(lease);
    assert!(cache.lock().unwrap().get(&key).is_none());
}
