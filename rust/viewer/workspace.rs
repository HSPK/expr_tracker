use super::*;

#[derive(Clone, Default, Serialize, Deserialize)]
pub(super) struct Workspace {
    pub revision: u64,
    pub root: Option<PathBuf>,
    runs: Vec<WorkspaceRun>,
    selected: Vec<String>,
}

#[derive(Clone, Serialize, Deserialize)]
struct WorkspaceRun {
    id: String,
    root: PathBuf,
    name: String,
    project: String,
    bytes: u64,
    modified: f64,
    files: Vec<LogFile>,
    source: String,
    color: String,
}

impl Workspace {
    pub(super) fn validate(&self) -> Result<()> {
        if self.revision >= (1u64 << 53)
            || self.runs.len() > 6
            || self.root.as_ref().is_some_and(|root| !root.is_absolute())
        {
            return Err(invalid("Invalid workspace revision, root, or run count"));
        }
        let mut ids = BTreeSet::new();
        let mut roots = BTreeSet::new();
        for run in &self.runs {
            if run.id.is_empty()
                || run.name.is_empty()
                || run.project.is_empty()
                || !run.root.is_absolute()
                || !ids.insert(&run.id)
                || !roots.insert(&run.root)
                || !run.modified.is_finite()
                || run.color.len() != 7
                || !run.color.starts_with('#')
                || !run.color.as_bytes()[1..].iter().all(u8::is_ascii_hexdigit)
                || !run.files.iter().any(|file| file.name == run.source)
                || run.files.iter().any(|file| {
                    log_file(&file.name).is_none()
                        || !["metrics", "spans"].contains(&file.kind.as_str())
                        || file.rank > (1u64 << 53) - 1
                })
            {
                return Err(invalid("Invalid or duplicate workspace run"));
            }
        }
        let mut selected = BTreeSet::new();
        if self.selected.iter().any(|id| !ids.contains(id) || !selected.insert(id)) {
            return Err(invalid("Workspace selection must contain unique saved runs"));
        }
        Ok(())
    }
}

pub(super) async fn load(State(viewer): State<Arc<Viewer>>) -> Result<Json<Workspace>> {
    blocking(move || {
        let mut workspace = viewer.auth.workspace();
        if workspace.root.is_none() {
            workspace.root = Some(viewer.root.clone());
        }
        Ok(workspace)
    })
    .await
}

pub(super) async fn save(
    State(viewer): State<Arc<Viewer>>,
    Json(workspace): Json<Workspace>,
) -> Result<Json<Workspace>> {
    blocking(move || viewer.auth.save_workspace(workspace)).await
}

#[cfg(test)]
mod tests {
    use super::*;

    fn sample() -> Workspace {
        serde_json::from_value(json!({
            "revision": 0, "root": "/runs",
            "runs": [{
                "id": "training", "root": "/runs/training", "name": "training", "project": "demo",
                "bytes": 12, "modified": 1.0, "color": "#8b9eff", "source": "metrics.jsonl",
                "files": [{"name": "metrics.jsonl", "kind": "metrics", "stream": null, "rank": 0}],
                "config": {"not": "persisted"}
            }],
            "selected": ["training"]
        })).unwrap()
    }

    #[test]
    fn shared_workspace_survives_restart_and_rejects_stale_writes() {
        let directory = tempfile::tempdir().unwrap();
        let path = directory.path().join("auth.json");
        std::fs::write(&path, r#"{"version":1,"key":"original","sessions":[]}"#).unwrap();
        let store = auth_store::AuthStore::open(Some(path.clone()), "ignored".into()).unwrap();
        assert_eq!(store.workspace().revision, 0);
        let saved = store.save_workspace(sample()).unwrap();
        let _: Workspace = serde_json::from_str(&serde_json::to_string(&saved).unwrap()).unwrap();
        assert_eq!(saved.revision, 1);
        assert_eq!(store.save_workspace(sample()).err().unwrap().0, StatusCode::CONFLICT);
        assert!(!std::fs::read_to_string(&path).unwrap().contains("persisted"));
        let token = store.create_session(1000).unwrap();
        drop(store);
        let store = auth_store::AuthStore::open(Some(path), "ignored".into()).unwrap();
        assert_eq!(store.key(), "original");
        assert!(store.contains_at(&token, 1001));
        assert_eq!(serde_json::to_value(store.workspace()).unwrap(), serde_json::to_value(saved).unwrap());
        let mut removed = store.workspace();
        removed.runs.clear();
        removed.selected.clear();
        assert_eq!(store.save_workspace(removed).unwrap().revision, 2);
        assert!(store.workspace().runs.is_empty());
    }

    #[test]
    fn invalid_or_duplicate_workspace_entries_are_rejected() {
        let saved = sample();
        assert!(saved.validate().is_ok());
        for field in ["root", "color", "source"] {
            let mut value = serde_json::to_value(&saved).unwrap();
            value["runs"][0][field] = json!("invalid");
            let invalid: Workspace = serde_json::from_value(value).unwrap();
            assert!(invalid.validate().is_err(), "{field}");
        }
        let mut duplicate = saved.clone();
        duplicate.runs.push(duplicate.runs[0].clone());
        assert!(duplicate.validate().is_err());
        let mut unknown = saved.clone();
        unknown.selected = vec!["missing".into()];
        assert!(unknown.validate().is_err());
        let mut duplicate = saved.clone();
        duplicate.selected.push("training".into());
        assert!(duplicate.validate().is_err());
        let mut oversized = saved;
        oversized.runs = vec![oversized.runs[0].clone(); 7];
        assert!(oversized.validate().is_err());
    }

    #[test]
    fn failed_workspace_persistence_keeps_the_previous_revision() {
        let directory = tempfile::tempdir().unwrap();
        let path = directory.path().join("auth.json");
        let store = auth_store::AuthStore::open(Some(path.clone()), "key".into()).unwrap();
        std::fs::remove_file(&path).unwrap();
        std::fs::create_dir(&path).unwrap();
        assert!(store.save_workspace(sample()).is_err());
        assert_eq!(store.workspace().revision, 0);
    }
}
