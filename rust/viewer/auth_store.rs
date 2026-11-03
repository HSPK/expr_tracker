use super::*;
use fs2::FileExt;
use std::fs::{File, OpenOptions};
use std::io::{Read, Write};

pub(super) const SESSION_SECONDS: u64 = 30 * 24 * 60 * 60;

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
            version: 1,
            key,
            sessions: Vec::new(),
            workspace: workspace::Workspace::default(),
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
                    if file.metadata()?.len() > 1024 * 1024 {
                        return Err(invalid_state());
                    }
                    #[cfg(unix)]
                    {
                        use std::os::unix::fs::PermissionsExt;
                        file.set_permissions(std::fs::Permissions::from_mode(0o600))?;
                    }
                    saved = serde_json::from_reader(file.take(1024 * 1024 + 1))
                        .map_err(|_| invalid_state())?;
                }
                Ok(path)
            })
            .transpose()?;
        if saved.version != 1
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
        self.data.lock().workspace.clone()
    }

    pub(super) fn save_workspace(&self, mut workspace: workspace::Workspace) -> Result<workspace::Workspace> {
        workspace.validate()?;
        let mut data = self.data.lock();
        if workspace.revision != data.workspace.revision {
            return Err(Error(
                StatusCode::CONFLICT,
                "Workspace changed in another browser. Shared runs have been reloaded; please try again.".into(),
            ));
        }
        workspace.revision = workspace.revision.checked_add(1)
            .filter(|revision| *revision < (1u64 << 53))
            .ok_or_else(|| invalid("Workspace revision limit reached"))?;
        let mut next = data.clone();
        next.workspace = workspace.clone();
        self.persist(&next)?;
        *data = next;
        Ok(workspace)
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
