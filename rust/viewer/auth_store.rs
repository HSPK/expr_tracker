use super::*;
use fs2::FileExt;
use std::fs::{File, OpenOptions};
use std::io::{Read, Write};

pub(super) const SESSION_SECONDS: u64 = 30 * 24 * 60 * 60;
const MAX_SAVED_BYTES: u64 = 32 * 1024 * 1024;

#[derive(Clone, Serialize, Deserialize)]
struct Session {
    token: String,
    expires: u64,
}

#[derive(Clone, Serialize, Deserialize)]
struct Saved {
    version: u8,
    key: String,
    sessions: Vec<Session>,
    #[serde(default)]
    workspace: workspace::Workspace,
    #[serde(default)]
    default_workspace: workspace::WorkspaceSummary,
    #[serde(default)]
    workspaces: Vec<workspace::SavedWorkspace>,
    #[serde(default)]
    catalog_revision: u64,
}

pub(super) struct AuthStore {
    data: Mutex<Saved>,
    path: Option<PathBuf>,
    _lock: Option<File>,
}

fn invalid_state() -> io::Error {
    io::Error::new(
        io::ErrorKind::InvalidData,
        "Invalid viewer authentication state",
    )
}

fn reject_symlink(path: &Path) -> io::Result<()> {
    match path.symlink_metadata() {
        Ok(metadata) if metadata.file_type().is_symlink() => Err(io::Error::new(
            io::ErrorKind::InvalidInput,
            "Viewer authentication files cannot be symlinks",
        )),
        Ok(_) => Ok(()),
        Err(error) if error.kind() == io::ErrorKind::NotFound => Ok(()),
        Err(error) => Err(error),
    }
}

impl AuthStore {
    pub(super) fn open(path: Option<PathBuf>, key: String) -> io::Result<Self> {
        let mut saved = Saved {
            version: 2,
            key,
            sessions: Vec::new(),
            workspace: workspace::Workspace::default(),
            default_workspace: workspace::WorkspaceSummary::default(),
            workspaces: Vec::new(),
            catalog_revision: 0,
        };
        let mut lock = None;
        let path = path
            .map(|path| -> io::Result<PathBuf> {
                let parent = path
                    .parent()
                    .filter(|parent| !parent.as_os_str().is_empty())
                    .unwrap_or(Path::new("."));
                let mut builder = std::fs::DirBuilder::new();
                builder.recursive(true);
                #[cfg(unix)]
                {
                    use std::os::unix::fs::DirBuilderExt;
                    builder.mode(0o700);
                }
                builder.create(parent)?;
                let path = parent
                    .canonicalize()?
                    .join(path.file_name().ok_or_else(invalid_state)?);
                reject_symlink(&path)?;
                let mut lock_name = path.as_os_str().to_os_string();
                lock_name.push(".lock");
                let lock_path = PathBuf::from(lock_name);
                reject_symlink(&lock_path)?;
                let mut options = OpenOptions::new();
                options.read(true).write(true).create(true).truncate(false);
                #[cfg(unix)]
                {
                    use std::os::unix::fs::OpenOptionsExt;
                    options.mode(0o600);
                }
                let file = options.open(lock_path)?;
                file.try_lock_exclusive().map_err(|_| {
                    io::Error::new(
                        io::ErrorKind::WouldBlock,
                        "Viewer authentication state is already in use",
                    )
                })?;
                lock = Some(file);
                if path.exists() {
                    let file = File::open(&path)?;
                    if file.metadata()?.len() > MAX_SAVED_BYTES {
                        return Err(invalid_state());
                    }
                    #[cfg(unix)]
                    {
                        use std::os::unix::fs::PermissionsExt;
                        file.set_permissions(std::fs::Permissions::from_mode(0o600))?;
                    }
                    saved = serde_json::from_reader(file.take(MAX_SAVED_BYTES + 1))
                        .map_err(|_| invalid_state())?;
                }
                Ok(path)
            })
            .transpose()?;
        if ![1, 2].contains(&saved.version)
            || saved.key.is_empty()
            || saved.key.len() > 256
            || saved.sessions.len() > 128
            || saved.sessions.iter().any(|session| {
                session.token.len() != 64
                    || !session.token.bytes().all(|byte| byte.is_ascii_hexdigit())
            })
        {
            return Err(invalid_state());
        }
        saved.workspace.validate().map_err(|_| invalid_state())?;
        let mut ids = BTreeSet::new();
        let mut names = BTreeSet::new();
        if saved.default_workspace.id != "default" || saved.catalog_revision >= (1u64 << 53) {
            return Err(invalid_state());
        }
        for summary in std::iter::once(&saved.default_workspace).chain(saved.workspaces.iter().map(|entry| &entry.summary)) {
            if !summary.valid() || !ids.insert(&summary.id) || !names.insert(&summary.name) {
                return Err(invalid_state());
            }
        }
        for entry in &saved.workspaces {
            entry.workspace.validate().map_err(|_| invalid_state())?;
        }
        saved.version = 2;
        let store = Self {
            data: Mutex::new(saved),
            path,
            _lock: lock,
        };
        if store.path.as_ref().is_some_and(|path| !path.exists()) {
            store.persist(&store.data.lock())?;
        }
        Ok(store)
    }

    fn persist(&self, data: &Saved) -> io::Result<()> {
        if let Some(path) = &self.path {
            let mut temporary = tempfile::NamedTempFile::new_in(path.parent().unwrap())?;
            serde_json::to_writer(&mut temporary, data).map_err(|_| invalid_state())?;
            if temporary.as_file().metadata()?.len() > MAX_SAVED_BYTES {
                return Err(io::Error::new(io::ErrorKind::InvalidData, "Saved workspaces exceed the 32 MiB state limit"));
            }
            temporary.flush()?;
            temporary.as_file().sync_all()?;
            temporary.persist(path).map_err(|error| error.error)?;
            #[cfg(unix)]
            File::open(path.parent().unwrap())?.sync_all()?;
        }

        Ok(())
    }

    pub(super) fn key(&self) -> String {
        self.data.lock().key.clone()
    }

    pub(super) fn workspace(&self) -> workspace::Workspace {
        let data = self.data.lock();
        Self::workspace_view(&data, &data.workspace, &data.default_workspace.id)
    }

    pub(super) fn workspace_by_id(&self, id: Option<&str>) -> Result<workspace::Workspace> {
        let data = self.data.lock();
        let id = id.unwrap_or(&data.default_workspace.id);
        Ok(Self::workspace_view(&data, Self::workspace_data(&data, id)?, id))
    }

    fn workspace_data<'a>(data: &'a Saved, id: &str) -> Result<&'a workspace::Workspace> {
        if id == data.default_workspace.id {return Ok(&data.workspace);}
        data.workspaces.iter().find(|entry| entry.summary.id == id).map(|entry| &entry.workspace)
            .ok_or_else(|| Error(StatusCode::NOT_FOUND, "Workspace not found".into()))
    }

    fn workspace_data_mut<'a>(data: &'a mut Saved, id: &str) -> Result<&'a mut workspace::Workspace> {
        if id == data.default_workspace.id {return Ok(&mut data.workspace);}
        data.workspaces.iter_mut().find(|entry| entry.summary.id == id).map(|entry| &mut entry.workspace)
            .ok_or_else(|| Error(StatusCode::NOT_FOUND, "Workspace not found".into()))
    }

    fn workspace_view(data: &Saved, state: &workspace::Workspace, id: &str) -> workspace::Workspace {
        let mut workspace = state.clone();
        workspace.id = Some(id.to_owned());
        workspace.catalog_revision = data.catalog_revision;
        workspace.workspaces = std::iter::once(data.default_workspace.clone())
            .chain(data.workspaces.iter().map(|entry| entry.summary.clone())).collect();
        workspace
    }

    fn check_revision(workspace: &workspace::Workspace, revision: u64) -> Result<u64> {
        if revision != workspace.revision {
            return Err(Error(
                StatusCode::CONFLICT,
                "Workspace changed in another browser. Shared runs have been reloaded; please try again.".into(),
            ));
        }
        revision.checked_add(1).filter(|revision| *revision < (1u64 << 53))
            .ok_or_else(|| invalid("Workspace revision limit reached"))
    }

    pub(super) fn save_workspace(&self, mut workspace: workspace::Workspace) -> Result<workspace::Workspace> {
        workspace.validate()?;
        let mut data = self.data.lock();
        let id = workspace.id.clone().unwrap_or_else(|| data.default_workspace.id.clone());
        let previous = Self::workspace_data(&data, &id)?;
        let revision = Self::check_revision(previous, workspace.revision)?;
        if workspace.pinned.is_none() {
            workspace.pinned = previous.pinned.clone();
        }
        if workspace.figures.is_none() {
            workspace.figures = previous.figures.clone();
        }
        if workspace.layout.is_none() {
            workspace.layout = previous.layout.clone();
        }
        workspace.preserve_group_options(previous);
        workspace.revision = revision;
        workspace.id = None;
        workspace.workspaces.clear();
        workspace.catalog_revision = 0;
        let mut next = data.clone();
        *Self::workspace_data_mut(&mut next, &id)? = workspace;
        self.persist(&next)?;
        *data = next;
        Ok(Self::workspace_view(&data, Self::workspace_data(&data, &id)?, &id))
    }

    pub(super) fn change_workspace(&self, action: workspace::WorkspaceAction) -> Result<workspace::Workspace> {
        use workspace::{SavedWorkspace, WorkspaceChange, WorkspaceSummary};
        let mut data = self.data.lock();
        let source = action.workspace.as_deref().unwrap_or(&data.default_workspace.id);
        let revision = Self::check_revision(Self::workspace_data(&data, source)?, action.revision)?;
        if action.layout.as_ref().is_some_and(|layout| !layout.valid()) {
            return Err(invalid("Invalid workspace layout"));
        }
        let mut next = data.clone();
        let source_state = Self::workspace_data_mut(&mut next, source)?;
        if let Some(layout) = action.layout {
            source_state.layout = Some(layout);
        }
        source_state.revision = revision;
        let creating = matches!(&action.change, WorkspaceChange::Create { .. });
        let destination;
        match action.change {
            WorkspaceChange::Create { name } | WorkspaceChange::Rename { name } => {
                let name = name.trim().to_owned();
                if next.workspaces.iter().any(|entry| entry.summary.name == name && (creating || entry.summary.id != source))
                    || (next.default_workspace.name == name && (creating || source != next.default_workspace.id))
                {
                    return Err(invalid("A workspace with this name already exists"));
                }
                let id = if creating {
                    let mut random = [0u8; 16];
                    getrandom::fill(&mut random).map_err(io::Error::other)?;
                    random.iter().map(|byte| format!("{byte:02x}")).collect()
                } else {
                    source.to_owned()
                };
                let summary = WorkspaceSummary { id, name };
                if !summary.valid() {
                    return Err(invalid("Workspace names must contain 1-200 characters without control characters"));
                }
                if creating {
                    let mut state = Self::workspace_data(&next, source)?.clone();
                    state.revision = 0;
                    next.workspaces.push(SavedWorkspace {
                        summary: summary.clone(), workspace: state,
                    });
                } else if source == next.default_workspace.id {
                    next.default_workspace = summary.clone();
                } else {
                    next.workspaces.iter_mut().find(|entry| entry.summary.id == source).unwrap().summary = summary.clone();
                }
                destination = summary.id;
                next.catalog_revision = next.catalog_revision.checked_add(1).filter(|value| *value < (1u64 << 53))
                    .ok_or_else(|| invalid("Workspace catalog revision limit reached"))?;
            }
            WorkspaceChange::SaveTo { id, target_revision } => {
                if id == source {return Err(invalid("Choose a different destination workspace"));}
                let revision = Self::check_revision(Self::workspace_data(&data, &id)?, target_revision)?;
                let mut state = Self::workspace_data(&next, source)?.clone();
                state.revision = revision;
                *Self::workspace_data_mut(&mut next, &id)? = state;
                destination = id;
            }
        }
        self.persist(&next)?;
        *data = next;
        Ok(Self::workspace_view(&data, Self::workspace_data(&data, &destination)?, &destination))
    }

    pub(super) fn contains_at(&self, token: &str, now: u64) -> bool {
        self.data.lock().sessions.iter().any(|session| {
            session.expires > now && auth::matches(token.as_bytes(), session.token.as_bytes())
        })
    }

    pub(super) fn create_session(&self, now: u64) -> io::Result<String> {
        let mut random = [0u8; 32];
        getrandom::fill(&mut random).map_err(io::Error::other)?;
        let token: String = random.iter().map(|byte| format!("{byte:02x}")).collect();
        let mut data = self.data.lock();
        let mut next = data.clone();
        next.sessions.retain(|session| session.expires > now);
        if next.sessions.len() >= 128 {
            next.sessions.remove(0);
        }
        next.sessions.push(Session {
            token: token.clone(),
            expires: now.saturating_add(SESSION_SECONDS),
        });
        self.persist(&next)?;
        *data = next;
        Ok(token)
    }

    pub(super) fn revoke(&self, token: &str) -> io::Result<()> {
        let mut data = self.data.lock();
        let mut next = data.clone();
        next.sessions
            .retain(|session| !auth::matches(token.as_bytes(), session.token.as_bytes()));
        self.persist(&next)?;
        *data = next;
        Ok(())
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn key_sessions_and_revocation_survive_restarts() {
        let directory = tempfile::tempdir().unwrap();
        let path = directory.path().join("auth.json");
        let store = AuthStore::open(Some(path.clone()), "original-key".into()).unwrap();
        let token = store.create_session(1000).unwrap();
        assert!(store.contains_at(&token, 1001));
        assert!(AuthStore::open(Some(path.clone()), "other-key".into()).is_err());
        #[cfg(unix)]
        {
            use std::os::unix::fs::PermissionsExt;
            assert_eq!(path.metadata().unwrap().permissions().mode() & 0o777, 0o600);
        }
        drop(store);
        let store = AuthStore::open(Some(path.clone()), "ignored-key".into()).unwrap();
        assert_eq!(store.key(), "original-key");
        assert!(store.contains_at(&token, 1001));
        assert!(!store.contains_at(&token, 1000 + SESSION_SECONDS));
        store.revoke(&token).unwrap();
        drop(store);
        let store = AuthStore::open(Some(path), "ignored-key".into()).unwrap();
        assert!(!store.contains_at(&token, 1001));
    }

    #[test]
    fn corrupt_state_is_not_replaced_with_a_new_key() {
        let directory = tempfile::tempdir().unwrap();
        let path = directory.path().join("auth.json");
        std::fs::write(&path, "{broken").unwrap();
        assert!(AuthStore::open(Some(path.clone()), "new-key".into()).is_err());
        assert_eq!(std::fs::read_to_string(path).unwrap(), "{broken");
    }

    #[test]
    fn failed_persistence_does_not_grant_a_session() {
        let directory = tempfile::tempdir().unwrap();
        let path = directory.path().join("auth.json");
        let store = AuthStore::open(Some(path.clone()), "key".into()).unwrap();
        std::fs::remove_file(&path).unwrap();
        std::fs::create_dir(&path).unwrap();
        assert!(store.create_session(1000).is_err());
        assert!(store.data.lock().sessions.is_empty());
    }
}
