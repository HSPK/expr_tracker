use super::*;

#[derive(Clone, Default, Serialize, Deserialize)]
pub(super) struct Workspace {
    pub revision: u64,
    pub root: Option<PathBuf>,
    runs: Vec<WorkspaceRun>,
    selected: Vec<String>,
    #[serde(default)]
    groups: Vec<WorkspaceGroup>,
}

#[derive(Clone, Serialize, Deserialize)]
struct WorkspaceGroup {
    id: String,
    name: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    style: Option<GroupStyle>,
}

#[derive(Clone, Serialize, Deserialize)]
struct GroupStyle {
    color: String,
    label: String,
}

fn valid_color(color: &str) -> bool {
    color.len() == 7 && color.starts_with('#') && color.as_bytes()[1..].iter().all(u8::is_ascii_hexdigit)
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
    #[serde(default, skip_serializing_if = "Option::is_none")]
    alias: Option<String>,
    #[serde(default, rename = "groupId", skip_serializing_if = "Option::is_none")]
    group_id: Option<String>,
}

impl Workspace {
    pub(super) fn validate(&self) -> Result<()> {
        if self.revision >= (1u64 << 53)
            || self.root.as_ref().is_some_and(|root| !azure::valid_root(root))
        {
            return Err(invalid("Invalid workspace revision or root"));
        }
        let mut ids = BTreeSet::new();
        let mut roots = BTreeSet::new();
        let mut groups = BTreeSet::new();
        for group in &self.groups {
            if group.id.trim().is_empty() || group.id.len() > 128
                || group.name.trim().is_empty() || group.name.chars().count() > 200
                || !groups.insert(&group.id)
                || group.style.as_ref().is_some_and(|style|
                    !valid_color(&style.color) || style.label.trim().is_empty() || style.label.chars().count() > 200)
            {
                return Err(invalid("Invalid or duplicate experiment group"));
            }
        }
        for run in &self.runs {
            if run.id.is_empty()
                || run.name.is_empty()
                || run.project.is_empty()
                || !azure::valid_root(&run.root)
                || !ids.insert(&run.id)
                || !roots.insert(&run.root)
                || run.alias.as_ref().is_some_and(|alias| alias.trim().is_empty() || alias.chars().count() > 200)
                || run.group_id.as_ref().is_some_and(|group| !groups.contains(group))
                || !run.modified.is_finite()
                || !valid_color(&run.color)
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

    #[test]
    fn accepts_more_than_six_selected_runs_and_azure_roots() {
        let mut saved = sample();
        let template = saved.runs[0].clone();
        saved.runs = (0..12).map(|i| WorkspaceRun {
            id: format!("run-{i}"),
            root: PathBuf::from(format!("az://account/container/run-{i}")),
            ..template.clone()
        }).collect();
        saved.selected = saved.runs.iter().map(|run| run.id.clone()).collect();
        saved.root = Some(PathBuf::from("az://account/container"));
        assert!(saved.validate().is_ok());
        let round_trip: Workspace = serde_json::from_slice(&serde_json::to_vec(&saved).unwrap()).unwrap();
        assert!(round_trip.validate().is_ok());
        assert_eq!(round_trip.runs[0].root.to_str().unwrap(), "az://account/container/run-0");
    }

    #[test]
    fn groups_and_aliases_persist_and_validate_references() {
        let mut saved = sample();
        assert!(saved.groups.is_empty());
        saved.groups.push(WorkspaceGroup { id: "group-1".into(), name: "Baselines".into(),
            style: Some(GroupStyle { color: "#123abc".into(), label: "Baseline curves".into() }) });
        saved.runs[0].alias = Some("Baseline A".into());
        saved.runs[0].group_id = Some("group-1".into());
        let directory = tempfile::tempdir().unwrap();
        let path = directory.path().join("auth.json");
        let store = auth_store::AuthStore::open(Some(path.clone()), "key".into()).unwrap();
        store.save_workspace(saved.clone()).unwrap();
        drop(store);
        let store = auth_store::AuthStore::open(Some(path), "key".into()).unwrap();
        let restored = store.workspace();
        assert_eq!(restored.groups[0].name, "Baselines");
        assert_eq!(restored.groups[0].style.as_ref().unwrap().color, "#123abc");
        assert_eq!(restored.groups[0].style.as_ref().unwrap().label, "Baseline curves");
        assert_eq!(restored.runs[0].alias.as_deref(), Some("Baseline A"));
        assert_eq!(restored.runs[0].name, "training");
        assert_eq!(restored.runs[0].group_id.as_deref(), Some("group-1"));
        let mut invalid = saved.clone();
        invalid.groups.clear();
        assert!(invalid.validate().is_err());
        invalid = saved.clone();
        invalid.groups.push(invalid.groups[0].clone());
        assert!(invalid.validate().is_err());
        invalid = saved.clone();
        invalid.groups[0].name = "  ".into();
        assert!(invalid.validate().is_err());
        invalid = saved.clone();
        invalid.groups[0].style.as_mut().unwrap().color = "invalid".into();
        assert!(invalid.validate().is_err());
        invalid = saved.clone();
        invalid.groups[0].style.as_mut().unwrap().label = " ".into();
        assert!(invalid.validate().is_err());
        invalid = saved;
        invalid.runs[0].alias = Some(" ".into());
        assert!(invalid.validate().is_err());
    }
}
