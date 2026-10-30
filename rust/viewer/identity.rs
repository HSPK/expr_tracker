use super::*;
use std::io::Read;
use std::time::SystemTime;

#[derive(Clone)]
pub(super) struct CachedIdentity {
    size: u64,
    modified: Option<SystemTime>,
    value: Option<(String, Option<String>)>,
}

pub(super) fn read(viewer: &Viewer, configs: &mut [PathBuf]) -> Option<(String, Option<String>)> {
    configs.sort_by_key(|path| {
        let name = path.file_name().unwrap_or_default().to_string_lossy();
        (
            match name.as_ref() {
                "config.json" => 0,
                "config.trainer-r0.json" => 1,
                _ => 2,
            },
            name.into_owned(),
        )
    });
    let path = configs.first()?;
    let metadata = path.metadata().ok()?;
    let size = metadata.len();
    let modified = metadata.modified().ok();
    if let Some(cached) = viewer.identities.lock().get(path) {
        if cached.size == size && cached.modified == modified {
            return cached.value.clone();
        }
    }
    let value = (|| {
        let limit = 16 * 1024 * 1024;
        if size > limit {
            return None;
        }
        let mut bytes = Vec::new();
        std::fs::File::open(path)
            .ok()?
            .take(limit + 1)
            .read_to_end(&mut bytes)
            .ok()?;
        if bytes.len() as u64 > limit {
            return None;
        }
        let parsed = viewer_json::parse(&bytes).ok()?;
        let tracker = parsed.value.get("tracker")?;
        let name = tracker.get("name")?.as_str()?.trim();
        if name.is_empty() || name.len() > 4096 {
            return None;
        }
        let project = tracker
            .get("project")
            .and_then(Value::as_str)
            .filter(|value| !value.trim().is_empty() && value.len() <= 4096)
            .map(str::to_owned);
        Some((name.to_owned(), project))
    })();
    let mut cache = viewer.identities.lock();
    if cache.len() >= 64 && !cache.contains_key(path) {
        if let Some(old) = cache.keys().next().cloned() {
            cache.remove(&old);
        }
    }
    cache.insert(
        path.clone(),
        CachedIdentity {
            size,
            modified,
            value: value.clone(),
        },
    );
    value
}
