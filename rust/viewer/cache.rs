use super::{Arc, Mutex, Result};
use indexmap::IndexMap;
use parking_lot::Condvar;
use std::hash::Hash;

pub(super) struct Cache<K, T> {
    pub entries: Mutex<IndexMap<K, Arc<Mutex<Option<T>>>>>,
    available: Condvar,
}

impl<K, T> Default for Cache<K, T> {
    fn default() -> Self {
        Self {
            entries: Mutex::new(IndexMap::new()),
            available: Condvar::new(),
        }
    }
}

struct Lease<'a, K, T> {
    cache: &'a Cache<K, T>,
    slot: Option<Arc<Mutex<Option<T>>>>,
}

impl<K, T> Drop for Lease<'_, K, T> {
    fn drop(&mut self) {
        // Release the pin under the registry lock so a capacity waiter cannot miss it.
        let _entries = self.cache.entries.lock();
        self.slot.take();
        self.cache.available.notify_all();
    }
}

impl<K: Eq + Hash + Clone, T> Cache<K, T> {
    pub fn with_slot<R>(
        &self,
        key: K,
        action: impl FnOnce(&mut Option<T>) -> Result<R>,
    ) -> Result<R> {
        let mut entries = self.entries.lock();
        let mut evicted = None;
        let slot = loop {
            if let Some(slot) = entries.shift_remove(&key) {
                entries.insert(key.clone(), slot.clone());
                break slot;
            }
            if entries.len() >= 32 {
                let idle = entries
                    .iter()
                    .filter(|(_, slot)| Arc::strong_count(slot) == 1);
                let candidate = idle
                    .clone()
                    .find(|(_, slot)| slot.lock().is_none())
                    .or_else(|| idle.into_iter().next())
                    .map(|(key, _)| key.clone());
                if let Some(old) = candidate {
                    evicted = entries.shift_remove(&old);
                } else {
                    self.available.wait(&mut entries);
                    continue;
                }
            }
            let slot = Arc::new(Mutex::new(None));
            entries.insert(key.clone(), slot.clone());
            break slot;
        };
        drop(entries);
        drop(evicted);
        let lease = Lease {
            cache: self,
            slot: Some(slot),
        };
        let mut value = lease.slot.as_ref().unwrap().lock();
        action(&mut value)
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::sync::mpsc;
    use std::time::Duration;

    #[test]
    fn recently_used_idle_entries_survive_capacity_eviction() {
        let cache = Cache::<usize, usize>::default();
        for key in 0..32 {
            cache
                .with_slot(key, |value| {
                    *value = Some(key);
                    Ok(())
                })
                .unwrap();
        }
        let oldest = *cache.entries.lock().keys().next().unwrap();
        cache
            .with_slot(oldest, |value| {
                assert_eq!(*value, Some(oldest));
                Ok(())
            })
            .unwrap();
        cache
            .with_slot(32, |value| {
                *value = Some(32);
                Ok(())
            })
            .unwrap();
        assert!(cache.entries.lock().contains_key(&oldest));
        assert_eq!(cache.entries.lock().len(), 32);
    }

    #[test]
    fn full_cache_waits_for_an_idle_slot_without_evicting_active_work() {
        let cache = Cache::<usize, ()>::default();
        let (entered_tx, entered_rx) = mpsc::channel();
        let (done_tx, done_rx) = mpsc::channel();
        let mut releases = Vec::new();
        std::thread::scope(|scope| {
            for key in 0..32 {
                let (release_tx, release_rx) = mpsc::channel();
                releases.push(release_tx);
                let entered = entered_tx.clone();
                let cache = &cache;
                scope.spawn(move || {
                    cache
                        .with_slot(key, |value| {
                            *value = Some(());
                            entered.send(()).unwrap();
                            release_rx.recv_timeout(Duration::from_secs(10)).unwrap();
                            Ok(())
                        })
                        .unwrap()
                });
            }
            for _ in 0..32 {
                entered_rx.recv_timeout(Duration::from_secs(5)).unwrap();
            }
            let cache = &cache;
            scope.spawn(move || {
                cache
                    .with_slot(32, |_| {
                        done_tx.send(()).unwrap();
                        Ok(())
                    })
                    .unwrap()
            });
            assert!(done_rx.recv_timeout(Duration::from_millis(100)).is_err());
            assert_eq!(cache.entries.lock().len(), 32);
            releases[0].send(()).unwrap();
            let admitted = done_rx.recv_timeout(Duration::from_secs(2));
            for release in &releases[1..] {
                release.send(()).unwrap();
            }
            assert!(admitted.is_ok());
        });
        assert_eq!(cache.entries.lock().len(), 32);
    }
}
