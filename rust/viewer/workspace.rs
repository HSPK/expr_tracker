use super::*;

#[derive(Clone, Default, Serialize, Deserialize)]
pub(super) struct Workspace {
    pub revision: u64,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub id: Option<String>,
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub workspaces: Vec<WorkspaceSummary>,
    #[serde(default, rename = "catalogRevision", skip_serializing_if = "is_zero")]
    pub catalog_revision: u64,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub layout: Option<WorkspaceLayout>,
    pub root: Option<PathBuf>,
    runs: Vec<WorkspaceRun>,
    selected: Vec<String>,
    #[serde(default)]
    groups: Vec<WorkspaceGroup>,
    #[serde(default)]
    pub pinned: Option<Vec<String>>,
    #[serde(default)]
    pub figures: Option<Vec<WorkspaceFigure>>,
}

fn is_zero(value: &u64) -> bool { *value == 0 }

#[derive(Clone, Serialize, Deserialize)]
pub(super) struct WorkspaceSummary {
    pub id: String,
    pub name: String,
}

impl Default for WorkspaceSummary {
    fn default() -> Self {
        Self { id: "default".into(), name: "Default".into() }
    }
}

impl WorkspaceSummary {
    pub(super) fn valid(&self) -> bool {
        !self.id.is_empty() && self.id.len() <= 128
            && self.id.bytes().all(|byte| byte.is_ascii_alphanumeric() || b"-_:".contains(&byte))
            && !self.name.trim().is_empty() && self.name.trim() == self.name
            && self.name.chars().count() <= 200 && !self.name.chars().any(char::is_control)
    }
}

#[derive(Clone, Serialize, Deserialize)]
pub(super) struct SavedWorkspace {
    #[serde(flatten)]
    pub summary: WorkspaceSummary,
    pub workspace: Workspace,
}

#[derive(Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub(super) struct WorkspaceLayout {
    columns: u8,
    section_rows: BTreeMap<String, u8>,
    section_columns: BTreeMap<String, u8>,
    section_order: BTreeMap<String, Vec<String>>,
}

impl WorkspaceLayout {
    pub(super) fn valid(&self) -> bool {
        (1..=4).contains(&self.columns)
            && self.section_rows.values().chain(self.section_columns.values()).all(|value| (1..=5).contains(value))
            && self.section_order.values().all(|metrics| {
                let mut unique = BTreeSet::new();
                metrics.iter().all(|metric| !metric.is_empty() && unique.insert(metric))
            })
    }
}

#[derive(Deserialize)]
pub(super) struct WorkspaceAction {
    pub revision: u64,
    #[serde(default)]
    pub workspace: Option<String>,
    #[serde(default)]
    pub layout: Option<WorkspaceLayout>,
    #[serde(flatten)]
    pub change: WorkspaceChange,
}

#[derive(Deserialize)]
#[serde(tag = "action", rename_all = "snake_case")]
pub(super) enum WorkspaceChange {
    Create { name: String },
    Rename { name: String },
    SaveTo { id: String, target_revision: u64 },
}

#[derive(Clone, Serialize, Deserialize)]
pub(super) struct WorkspaceFigure {
    id: String,
    metric: String,
    automatic: bool,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    hidden: Option<bool>,
    settings: FigureSettings,
}

#[derive(Clone, Serialize, Deserialize)]
struct FigureSettings {
    smoothing: f64,
    scale: String,
    min: Option<f64>,
    max: Option<f64>,
    points: String,
    height: u16,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    width: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    source: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    axis: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    aggregation: Option<FigureAggregation>,
}

#[derive(Clone, Serialize, Deserialize)]
struct FigureAggregation {
    mode: String,
    sources: Vec<String>,
    pattern: String,
}

impl FigureSettings {
    fn valid(&self) -> bool {
        let valid_source = |name: &str| name.starts_with("metrics") && log_file(name).is_some();
        self.smoothing.is_finite() && (0.0..=0.99).contains(&self.smoothing)
            && ["linear", "log"].contains(&self.scale.as_str())
            && ["auto", "show", "hide"].contains(&self.points.as_str())
            && (160..=640).contains(&self.height)
            && self.width.as_deref().is_none_or(|width| ["quarter", "third", "half", "wide"].contains(&width))
            && self.axis.as_deref().is_none_or(|axis| ["step", "time", "relative"].contains(&axis))
            && self.source.as_deref().is_none_or(valid_source)
            && self.min.iter().chain(self.max.iter()).all(|value| value.is_finite() && (self.scale != "log" || *value > 0.0))
            && !matches!((self.min, self.max), (Some(min), Some(max)) if min >= max)
            && self.min != Some(f64::MAX) && self.max != Some(-f64::MAX)
            && !(self.scale == "log" && self.max == Some(f64::from_bits(1)))
            && self.aggregation.as_ref().is_none_or(|aggregation| {
                let mut sources = BTreeSet::new();
                ["overlay", "sum", "mean", "max", "min"].contains(&aggregation.mode.as_str())
                    && (!aggregation.pattern.trim().is_empty() || !aggregation.sources.is_empty())
                    && aggregation.sources.len() <= 128
                    && aggregation.sources.iter().all(|source| valid_source(source) && sources.insert(source))
            })
    }
}

#[derive(Clone, Serialize, Deserialize)]
struct WorkspaceGroup {
    id: String,
    name: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    style: Option<GroupStyle>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    merge: Option<bool>,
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
    pub(super) fn preserve_group_options(&mut self, previous: &Self) {
        for group in &mut self.groups {
            if group.merge.is_none() {
                group.merge = previous.groups.iter().find(|saved| saved.id == group.id).and_then(|saved| saved.merge);
            }
        }
    }

    pub(super) fn validate(&self) -> Result<()> {
        if self.revision >= (1u64 << 53)
            || self.root.as_ref().is_some_and(|root| !azure::valid_root(root))
            || self.layout.as_ref().is_some_and(|layout| !layout.valid())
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
        let mut pinned = BTreeSet::new();
        if self.pinned.iter().flatten().any(|metric| metric.is_empty() || !pinned.insert(metric)) {
            return Err(invalid("Pinned metrics must contain unique nonempty names"));
        }
        let mut figures = BTreeSet::new();
        if self.figures.iter().flatten().any(|figure| figure.id.is_empty()
            || figure.metric.is_empty() || !figures.insert(&figure.id)
            || (figure.automatic && figure.id != figure.metric)
            || (!figure.automatic && !figure.id.starts_with("figure:"))
            || !figure.settings.valid())
        {
            return Err(invalid("Invalid or duplicate workspace figure"));
        }
        Ok(())
    }
}

#[derive(Default, Deserialize)]
pub(super) struct WorkspaceQuery {
    workspace: Option<String>,
}

pub(super) async fn load(State(viewer): State<Arc<Viewer>>, Query(query): Query<WorkspaceQuery>) -> Result<Json<Workspace>> {
    blocking(move || {
        let mut workspace = viewer.auth.workspace_by_id(query.workspace.as_deref())?;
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

pub(super) async fn change(
    State(viewer): State<Arc<Viewer>>,
    Json(action): Json<WorkspaceAction>,
) -> Result<Json<Workspace>> {
    blocking(move || {
        let mut workspace = viewer.auth.change_workspace(action)?;
        if workspace.root.is_none() {
            workspace.root = Some(viewer.root.clone());
        }
        Ok(workspace)
    }).await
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

    fn action(store: &auth_store::AuthStore, id: &str, change: Value) -> Result<Workspace> {
        let current = store.workspace_by_id(Some(id))?;
        let mut value = change;
        value["workspace"] = json!(id);
        value["revision"] = json!(current.revision);
        store.change_workspace(serde_json::from_value(value).unwrap())
    }

    #[test]
    fn named_workspaces_keep_independent_content_revisions_and_survive_restart() {
        let directory = tempfile::tempdir().unwrap();
        let path = directory.path().join("auth.json");
        std::fs::write(&path, r#"{"version":1,"key":"original","sessions":[]}"#).unwrap();
        let store = auth_store::AuthStore::open(Some(path.clone()), "ignored".into()).unwrap();
        assert_eq!(store.workspace().id.as_deref(), Some("default"));
        let mut original = sample();
        original.layout = Some(serde_json::from_value(json!({
            "columns": 3, "sectionRows": {"train": 2}, "sectionColumns": {"train": 3},
            "sectionOrder": {"train": ["loss", "reward"]}
        })).unwrap());
        store.save_workspace(original).unwrap();
        let created = action(&store, "default", json!({"action": "create", "name": "Comparison"})).unwrap();
        let id = created.id.clone().unwrap();
        assert_ne!(id, "default");
        assert_eq!(created.selected, ["training"]);
        let mut default = store.workspace();
        let mut named = store.workspace_by_id(Some(&id)).unwrap();
        named.selected.clear();
        let saved = store.save_workspace(named.clone()).unwrap();
        default.pinned = Some(vec!["loss".into()]);
        assert!(store.save_workspace(default).is_ok());
        assert_eq!(store.save_workspace(named).err().unwrap().0, StatusCode::CONFLICT);
        assert_eq!(store.workspace_by_id(Some(&id)).unwrap().revision, saved.revision);
        let renamed = action(&store, &id, json!({"action": "rename", "name": "Renamed"})).unwrap();
        assert_eq!(renamed.workspaces.iter().find(|entry| entry.id == id).unwrap().name, "Renamed");
        assert!(store.workspace().catalog_revision > 0);
        drop(store);
        let store = auth_store::AuthStore::open(Some(path), "ignored".into()).unwrap();
        assert_eq!(store.key(), "original");
        assert_eq!(store.workspace().selected, ["training"]);
        let restored = store.workspace_by_id(Some(&id)).unwrap();
        assert!(restored.selected.is_empty());
        assert_eq!(serde_json::to_value(restored.layout).unwrap()["sectionColumns"]["train"], 3);
        assert_eq!(store.workspace_by_id(Some("missing")).err().unwrap().0, StatusCode::NOT_FOUND);
    }

    #[test]
    fn named_workspace_order_survives_selection_renaming_and_restart() {
        let directory = tempfile::tempdir().unwrap();
        let path = directory.path().join("auth.json");
        let store = auth_store::AuthStore::open(Some(path.clone()), "key".into()).unwrap();
        let first = action(&store, "default", json!({"action": "create", "name": "Zulu"})).unwrap();
        let first_id = first.id.unwrap();
        let second = action(&store, &first_id, json!({"action": "create", "name": "Alpha"})).unwrap();
        let expected = vec!["default".to_owned(), first_id.clone(), second.id.clone().unwrap()];
        let order = |workspace: Workspace| workspace.workspaces.into_iter().map(|entry| entry.id).collect::<Vec<_>>();
        assert_eq!(order(second), expected);
        assert_eq!(order(store.workspace_by_id(Some(&first_id)).unwrap()), expected);
        let renamed = action(&store, &first_id, json!({"action": "rename", "name": "Aardvark"})).unwrap();
        assert_eq!(order(renamed), expected);
        let renamed_default = action(&store, "default", json!({"action": "rename", "name": "Last"})).unwrap();
        assert_eq!(order(renamed_default), expected);
        drop(store);
        let restored = auth_store::AuthStore::open(Some(path), "ignored".into()).unwrap();
        assert_eq!(order(restored.workspace_by_id(Some(&first_id)).unwrap()), expected);
    }

    #[test]
    fn named_workspace_copy_checks_both_revisions_and_keeps_destination_name() {
        let store = auth_store::AuthStore::open(None, "key".into()).unwrap();
        store.save_workspace(sample()).unwrap();
        let target = action(&store, "default", json!({"action": "create", "name": "Target"})).unwrap();
        let id = target.id.unwrap();
        let mut edited = store.workspace_by_id(Some(&id)).unwrap();
        edited.selected.clear();
        store.save_workspace(edited).unwrap();
        let before = store.workspace();
        assert_eq!(action(&store, "default", json!({"action": "save_to", "id": id, "target_revision": 0}))
            .err().unwrap().0, StatusCode::CONFLICT);
        assert_eq!(store.workspace().revision, before.revision);
        let saved = action(&store, "default", json!({"action": "save_to", "id": id, "target_revision": 1})).unwrap();
        assert_eq!(saved.selected, ["training"]);
        assert_eq!(saved.revision, 2);
        assert_eq!(saved.workspaces.iter().find(|entry| entry.id == id).unwrap().name, "Target");
        for name in ["", "  ", "Target", "line\nbreak", &"x".repeat(201)] {
            assert!(action(&store, "default", json!({"action": "create", "name": name})).is_err());
        }
        assert_eq!(store.workspace().workspaces.len(), 2);
    }

    #[test]
    fn shared_workspace_survives_restart_and_rejects_stale_writes() {
        let directory = tempfile::tempdir().unwrap();
        let path = directory.path().join("auth.json");
        std::fs::write(&path, r#"{"version":1,"key":"original","sessions":[]}"#).unwrap();
        let store = auth_store::AuthStore::open(Some(path.clone()), "ignored".into()).unwrap();
        assert_eq!(store.workspace().revision, 0);
        let mut workspace = sample();
        workspace.pinned = Some(vec!["train/loss".into(), "eval/accuracy".into()]);
        let saved = store.save_workspace(workspace).unwrap();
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
        for pins in [vec!["loss".into(), "loss".into()], vec!["".into()]] {
            let mut invalid = sample();
            invalid.pinned = Some(pins);
            assert!(invalid.validate().is_err());
        }
    }

    #[test]
    fn legacy_updates_preserve_pins_and_explicit_empty_clears_them() {
        let store = auth_store::AuthStore::open(None, "key".into()).unwrap();
        assert!(store.workspace().pinned.is_none());
        let mut workspace = sample();
        workspace.pinned = Some(vec!["loss".into(), "accuracy".into()]);
        let saved = store.save_workspace(workspace).unwrap();
        let mut legacy = sample();
        legacy.revision = saved.revision;
        let mut saved = store.save_workspace(legacy).unwrap();
        assert_eq!(saved.pinned, Some(vec!["loss".into(), "accuracy".into()]));
        saved.pinned = Some(Vec::new());
        assert_eq!(store.save_workspace(saved).unwrap().pinned, Some(Vec::new()));
    }

    #[test]
    fn figures_persist_independent_settings_and_survive_legacy_writes() {
        let directory = tempfile::tempdir().unwrap();
        let path = directory.path().join("auth.json");
        let mut workspace = sample();
        let figure = json!({"id": "figure:eval", "metric": "loss", "automatic": false,
            "settings": {"smoothing": 0.5, "scale": "linear", "min": null, "max": null,
                "points": "auto", "height": 220, "source": "metrics.eval-r0.jsonl", "axis": "time"}});
        workspace.figures = Some(vec![serde_json::from_value(figure.clone()).unwrap()]);
        let store = auth_store::AuthStore::open(Some(path.clone()), "key".into()).unwrap();
        store.save_workspace(workspace).unwrap();
        drop(store);
        let store = auth_store::AuthStore::open(Some(path), "key".into()).unwrap();
        let saved = store.workspace();
        assert_eq!(serde_json::to_value(&saved.figures.as_ref().unwrap()[0]).unwrap(), figure);
        let mut legacy = saved.clone();
        legacy.figures = None;
        let mut updated = store.save_workspace(legacy).unwrap();
        assert_eq!(updated.figures.as_ref().unwrap().len(), 1);
        for (field, invalid) in [("axis", json!("bad")), ("source", json!("../metrics.jsonl")),
            ("smoothing", json!(1)), ("height", json!(159)), ("max", json!(-1))] {
            let mut value = figure.clone();
            value["settings"][field] = invalid;
            if field == "max" {value["settings"]["min"] = json!(0);}
            let mut invalid = saved.clone();
            invalid.figures = Some(vec![serde_json::from_value(value).unwrap()]);
            assert!(invalid.validate().is_err(), "{field}");
        }
        let mut duplicate = saved.clone();
        let figure = duplicate.figures.as_ref().unwrap()[0].clone();
        duplicate.figures.as_mut().unwrap().push(figure);
        assert!(duplicate.validate().is_err());
        updated.figures = Some(Vec::new());
        assert!(store.save_workspace(updated).unwrap().figures.unwrap().is_empty());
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
        assert!(action(&store, "default", json!({"action": "create", "name": "Unsaved"})).is_err());
        assert_eq!(store.workspace().workspaces.len(), 1);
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
            style: Some(GroupStyle { color: "#123abc".into(), label: "Baseline curves".into() }), merge: Some(true) });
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
        assert_eq!(restored.groups[0].merge, Some(true));
        let mut legacy = restored.clone();
        legacy.groups[0].merge = None;
        let mut updated = store.save_workspace(legacy).unwrap();
        assert_eq!(updated.groups[0].merge, Some(true));
        updated.groups[0].merge = Some(false);
        assert_eq!(store.save_workspace(updated).unwrap().groups[0].merge, Some(false));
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
