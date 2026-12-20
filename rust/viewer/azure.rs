use super::*;
use reqwest::blocking::Client;
use std::io::{Read, Seek};
use std::process::{Command, Stdio};
use std::time::{Duration, Instant, SystemTime};

#[derive(Clone, Debug)]
pub(super) struct Location {
    account: String,
    container: String,
    prefix: String,
}

impl Location {
    pub fn from_path(path: &Path) -> Result<Option<Self>> {
        let text = path.to_string_lossy();
        if !text.starts_with("az:") {
            return Ok(None);
        }
        let rest = text
            .strip_prefix("az://")
            .ok_or_else(|| invalid("Use az://account/container/path"))?;
        let mut parts = rest.splitn(3, '/');
        let account = parts.next().unwrap_or_default();
        let container = parts.next().unwrap_or_default();
        let prefix = parts.next().unwrap_or_default().trim_end_matches('/');
        if !(3..=24).contains(&account.len())
            || !account
                .bytes()
                .all(|b| b.is_ascii_lowercase() || b.is_ascii_digit())
            || !(3..=63).contains(&container.len())
            || !container
                .bytes()
                .all(|b| b.is_ascii_lowercase() || b.is_ascii_digit() || b == b'-')
            || container.starts_with('-')
            || container.ends_with('-')
            || container.contains("--")
            || (!prefix.is_empty()
                && prefix
                    .split('/')
                    .any(|p| p.is_empty() || p == "." || p == ".."))
            || prefix.contains(['\\', '?', '#'])
            || prefix.chars().any(char::is_control)
        {
            return Err(invalid(
                "Invalid Azure path; use az://account/container/path without credentials",
            ));
        }
        Ok(Some(Self {
            account: account.into(),
            container: container.into(),
            prefix: prefix.into(),
        }))
    }

    pub fn uri(&self) -> String {
        let base = format!("az://{}/{}", self.account, self.container);
        if self.prefix.is_empty() {
            base
        } else {
            format!("{base}/{}", self.prefix)
        }
    }

    fn child(&self, prefix: &str) -> Self {
        Self {
            prefix: prefix.trim_end_matches('/').into(),
            ..self.clone()
        }
    }

    fn listing_prefix(&self) -> String {
        if self.prefix.is_empty() {
            String::new()
        } else {
            format!("{}/", self.prefix)
        }
    }

    fn url(&self, name: Option<&str>) -> Result<reqwest::Url> {
        let mut url =
            reqwest::Url::parse(&format!("https://{}.blob.core.windows.net", self.account))
                .map_err(|_| invalid("Invalid Azure account"))?;
        {
            let mut segments = url
                .path_segments_mut()
                .map_err(|_| invalid("Invalid Azure URL"))?;
            segments.push(&self.container);
            if let Some(name) = name {
                for part in name.split('/') {
                    segments.push(part);
                }
            }
        }
        Ok(url)
    }
}

pub(super) fn valid_root(path: &Path) -> bool {
    matches!(Location::from_path(path), Ok(Some(_))) || path.is_absolute()
}

#[derive(Default, Deserialize)]
#[serde(rename_all = "PascalCase")]
struct Enumeration {
    #[serde(default)]
    blobs: Blobs,
    #[serde(default)]
    next_marker: String,
}

#[derive(Clone, Default, Deserialize)]
struct Blobs {
    #[serde(rename = "Blob", default)]
    files: Vec<Blob>,
    #[serde(rename = "BlobPrefix", default)]
    prefixes: Vec<BlobPrefix>,
}

#[derive(Clone, Deserialize)]
#[serde(rename_all = "PascalCase")]
struct BlobPrefix {
    name: String,
}

#[derive(Clone, Deserialize)]
#[serde(rename_all = "PascalCase")]
struct Blob {
    name: String,
    properties: Properties,
}

#[derive(Clone, Deserialize)]
struct Properties {
    #[serde(rename = "Etag", alias = "ETag")]
    etag: String,
    #[serde(rename = "Content-Length")]
    size: u64,
    #[serde(rename = "Last-Modified")]
    modified: String,
}

struct Snapshot {
    directory: Arc<tempfile::TempDir>,
    versions: BTreeMap<String, String>,
    checked: Option<(Instant, Vec<Run>)>,
}

struct Listing {
    checked: Instant,
    blobs: Blobs,
}

#[derive(Default)]
struct State {
    token: Option<(String, u64)>,
    client: Option<Client>,
}

#[derive(Default)]
pub(super) struct Azure {
    state: Mutex<State>,
    listings: cache::Cache<String, Listing>,
    snapshots: cache::Cache<String, Snapshot>,
    #[cfg(test)]
    endpoint: Option<String>,
}

fn remote_error(error: reqwest::Error) -> Error {
    Error(
        StatusCode::BAD_GATEWAY,
        format!("Azure request failed: {}", error.without_url()),
    )
}

fn access_token() -> Result<Value> {
    let mut output = tempfile::tempfile()?;
    let mut child = Command::new("az")
        .args([
            "account",
            "get-access-token",
            "--resource",
            "https://storage.azure.com/",
            "--output",
            "json",
            "--only-show-errors",
        ])
        .stdin(Stdio::null())
        .stdout(output.try_clone()?)
        .stderr(Stdio::null())
        .spawn()
        .map_err(|e| {
            invalid(format!(
                "Cannot run Azure CLI: {e}. Install az and run az login on the viewer host."
            ))
        })?;
    let deadline = Instant::now() + Duration::from_secs(60);
    loop {
        if let Some(status) = child.try_wait()? {
            if !status.success() {
                return Err(Error(StatusCode::BAD_GATEWAY, "Azure CLI authentication failed. Run az login on the viewer host and verify the selected tenant.".into()));
            }
            break;
        }
        if Instant::now() >= deadline {
            child.kill()?;
            child.wait()?;
            return Err(Error(
                StatusCode::GATEWAY_TIMEOUT,
                "Azure CLI authentication timed out".into(),
            ));
        }
        std::thread::sleep(Duration::from_millis(50));
    }
    output.rewind()?;
    let mut bytes = Vec::new();
    output.take(1024 * 1024).read_to_end(&mut bytes)?;
    serde_json::from_slice(&bytes).map_err(|_| invalid("Azure CLI returned invalid token JSON"))
}

impl Azure {
    fn url(&self, location: &Location, name: Option<&str>) -> Result<reqwest::Url> {
        let url = location.url(name)?;
        #[cfg(test)]
        if let Some(endpoint) = &self.endpoint {
            return reqwest::Url::parse(&format!("{endpoint}{}", url.path()))
                .map_err(|_| invalid("Invalid test endpoint"));
        }
        Ok(url)
    }

    fn client(state: &mut State) -> Result<Client> {
        let now = SystemTime::now()
            .duration_since(UNIX_EPOCH)
            .unwrap_or_default()
            .as_secs();
        if !state
            .token
            .as_ref()
            .is_some_and(|(_, expires)| *expires > now + 120)
        {
            let value = access_token()?;
            let token = value["accessToken"]
                .as_str()
                .filter(|t| !t.is_empty())
                .ok_or_else(|| invalid("Azure CLI did not return an access token"))?;
            let expires = value["expires_on"]
                .as_u64()
                .or_else(|| value["expires_on"].as_str().and_then(|s| s.parse().ok()))
                .ok_or_else(|| invalid("Azure CLI did not return expires_on; update Azure CLI"))?;
            state.token = Some((token.into(), expires));
            state.client = None;
        }
        if let Some(client) = &state.client {
            return Ok(client.clone());
        }
        let mut headers = header::HeaderMap::new();
        let mut authorization =
            HeaderValue::from_str(&format!("Bearer {}", state.token.as_ref().unwrap().0))
                .map_err(|_| invalid("Azure CLI returned an invalid token"))?;
        authorization.set_sensitive(true);
        headers.insert(header::AUTHORIZATION, authorization);
        headers.insert("x-ms-version", HeaderValue::from_static("2023-11-03"));
        let client = Client::builder()
            .default_headers(headers)
            .timeout(Duration::from_secs(60))
            .redirect(reqwest::redirect::Policy::none())
            .build()
            .map_err(remote_error)?;
        state.client = Some(client.clone());
        Ok(client)
    }

    fn list(&self, client: &Client, location: &Location, prefix: &str) -> Result<Blobs> {
        let mut result = Blobs::default();
        let mut marker = String::new();
        loop {
            let response = client
                .get(self.url(location, None)?)
                .header("x-ms-date", httpdate::fmt_http_date(SystemTime::now()))
                .query(&[
                    ("restype", "container"),
                    ("comp", "list"),
                    ("prefix", prefix),
                    ("delimiter", "/"),
                    ("maxresults", "5000"),
                    ("marker", marker.as_str()),
                ])
                .send()
                .map_err(remote_error)?
                .error_for_status()
                .map_err(remote_error)?;
            let text = response.text().map_err(remote_error)?;
            let page: Enumeration = quick_xml::de::from_str(&text)
                .map_err(|e| invalid(format!("Invalid Azure listing: {e}")))?;
            result.files.extend(page.blobs.files);
            result.prefixes.extend(page.blobs.prefixes);
            if page.next_marker.is_empty() {
                return Ok(result);
            }
            if page.next_marker == marker {
                return Err(invalid("Azure listing marker did not advance"));
            }
            marker = page.next_marker;
        }
    }

    pub fn browse(&self, location: &Location) -> Result<directories::Listing> {
        let client = Self::client(&mut self.state.lock())?;
        let prefix = location.listing_prefix();
        let blobs = self.list(&client, location, &prefix)?;
        if !prefix.is_empty() && blobs.files.is_empty() && blobs.prefixes.is_empty() {
            return Err(Error(
                StatusCode::NOT_FOUND,
                "Azure prefix contains no blobs".into(),
            ));
        }
        let mut directories = Vec::new();
        for item in blobs.prefixes {
            let name = item
                .name
                .strip_prefix(&prefix)
                .ok_or_else(|| invalid("Invalid Azure prefix"))?;
            directories.push(directories::Directory {
                name: name.trim_end_matches('/').into(),
                path: location.child(&item.name).uri(),
            });
        }
        directories.sort_by(|a, b| a.name.cmp(&b.name));
        let parent = if location.prefix.is_empty() {
            None
        } else {
            Some(
                location
                    .child(
                        location
                            .prefix
                            .rsplit_once('/')
                            .map_or("", |(parent, _)| parent),
                    )
                    .uri(),
            )
        };
        Ok(directories::Listing {
            path: location.uri(),
            parent,
            directories,
        })
    }

    pub fn discover(&self, viewer: &Viewer, location: &Location) -> Result<Vec<Run>> {
        self.discover_sources(viewer, location, Some(&[]), false)
    }

    pub fn cached_source(&self, location: &Location, source: &str, version: &str) -> Result<Option<Run>> {
        let key = serde_json::to_string(&(location.uri(), Some(vec![source]), false))?;
        self.snapshots.with_slot(key, |snapshot| {
            Ok(snapshot.as_ref()
                .and_then(|snapshot| snapshot.checked.as_ref())
                .and_then(|(_, runs)| runs.first())
                .filter(|run| run.version.as_deref() == Some(version))
                .cloned())
        })
    }

    pub fn discover_sources(
        &self,
        viewer: &Viewer,
        location: &Location,
        sources: Option<&[String]>,
        full_config: bool,
    ) -> Result<Vec<Run>> {
        let started = Instant::now();
        let mut sources = sources.map(|files| files.to_vec());
        if let Some(files) = &mut sources {
            files.sort();
            files.dedup();
        }
        let key = serde_json::to_string(&(location.uri(), &sources, full_config))?;
        self.snapshots.with_slot(key, |snapshot| {
            if let Some((checked, runs)) = snapshot.as_ref().and_then(|s| s.checked.as_ref()) {
                if *checked >= started {
                    return Ok(runs.clone());
                }
            }
            let runs = self.refresh_snapshot(
                viewer,
                location,
                snapshot,
                sources.as_deref(),
                full_config,
                started,
            )?;
            snapshot.as_mut().unwrap().checked = Some((Instant::now(), runs.clone()));
            Ok(runs)
        })
    }

    fn shared_listing(
        &self,
        client: &Client,
        location: &Location,
        prefix: &str,
        started: Instant,
    ) -> Result<Blobs> {
        let key = serde_json::to_string(&(location.uri(), prefix))?;
        self.listings.with_slot(key, |previous| {
            if let Some(listing) = previous.as_ref().filter(|l| l.checked >= started) {
                return Ok(listing.blobs.clone());
            }
            let blobs = self.list(client, location, prefix)?;
            *previous = Some(Listing {
                checked: Instant::now(),
                blobs: blobs.clone(),
            });
            Ok(blobs)
        })
    }

    fn refresh_snapshot(
        &self,
        viewer: &Viewer,
        location: &Location,
        previous: &mut Option<Snapshot>,
        sources: Option<&[String]>,
        full_config: bool,
        started: Instant,
    ) -> Result<Vec<Run>> {
        let client = Self::client(&mut self.state.lock())?;
        let prefix = location.listing_prefix();
        let listing = self.shared_listing(&client, location, &prefix, started)?;
        let mut files = Vec::new();
        let mut logs = BTreeMap::new();
        for blob in listing.files {
            let name = blob
                .name
                .strip_prefix(&prefix)
                .ok_or_else(|| invalid("Invalid Azure blob prefix"))?;
            if let Some(file) = log_file(name) {
                logs.insert(name.to_owned(), file);
                files.push(blob);
            } else if name == "config.json"
                || (name.starts_with("config.") && name.ends_with(".json"))
            {
                files.push(blob);
            }
        }
        for name in logs.keys() {
            let parts = format!("{prefix}{name}.parts/");
            if !listing.prefixes.iter().any(|entry| entry.name == parts) {
                continue;
            }
            for blob in self
                .shared_listing(&client, location, &parts, started)?
                .files
            {
                let part = blob.name.strip_prefix(&parts).unwrap_or_default();
                if part.strip_suffix(".jsonl").is_some_and(|n| {
                    !n.is_empty()
                        && n.bytes().all(|b| b.is_ascii_digit())
                        && n.parse::<u64>().is_ok()
                }) {
                    files.push(blob);
                }
            }
        }
        let selected = match sources {
            Some(names) => names.to_vec(),
            None => logs
                .get("metrics.jsonl")
                .or_else(|| logs.values().find(|file| file.kind == "metrics"))
                .map(|file| vec![file.name.clone()])
                .unwrap_or_default(),
        };
        if selected.iter().any(|name| !logs.contains_key(name)) {
            return Err(Error(
                StatusCode::NOT_FOUND,
                "Log source not found in this run".into(),
            ));
        }
        let preferred_config = files
            .iter()
            .filter_map(|blob| {
                blob.name
                    .strip_prefix(&prefix)
                    .filter(|name| name.starts_with("config"))
            })
            .min_by_key(|name| (identity::priority(name), *name));
        let downloads: Vec<_> = files
            .iter()
            .filter(|blob| {
                let name = blob.name.strip_prefix(&prefix).unwrap_or_default();
                (name.starts_with("config") && (full_config || preferred_config == Some(name)))
                    || selected.iter().any(|source| {
                        name == source || name.starts_with(&format!("{source}.parts/"))
                    })
            })
            .cloned()
            .collect();
        let uri = location.uri();
        let snapshot = sync_snapshot(previous.as_ref(), &prefix, &downloads, |blob, target| {
            let mut response = client
                .get(self.url(location, Some(&blob.name))?)
                .header("x-ms-date", httpdate::fmt_http_date(SystemTime::now()))
                .header(header::IF_MATCH, &blob.properties.etag)
                .send()
                .map_err(remote_error)?
                .error_for_status()
                .map_err(remote_error)?;
            let mut output = std::fs::File::create(target)?;
            response.copy_to(&mut output).map_err(remote_error)?;
            Ok(())
        })?;
        let mut runs = Vec::new();
        if !logs.is_empty() {
            let mut run = Run {
                id: format!("{:x}", Sha256::digest(uri.as_bytes())),
                root: PathBuf::from(&uri),
                directory: snapshot.directory.path().canonicalize()?,
                snapshot: Some(snapshot.directory.clone()),
                version: Some(format!("{:x}", Sha256::digest(serde_json::to_vec(&snapshot.versions)?))),
                files: logs.into_values().collect(),
                bytes: files
                    .iter()
                    .filter(|blob| {
                        let name = blob.name.strip_prefix(&prefix).unwrap_or_default();
                        log_file(name).is_some() || name.contains(".jsonl.parts/")
                    })
                    .map(|blob| blob.properties.size)
                    .sum(),
                modified: 0.0,
                name: location
                    .prefix
                    .rsplit('/')
                    .next()
                    .filter(|n| !n.is_empty())
                    .unwrap_or(&location.container)
                    .into(),
                project: location
                    .prefix
                    .rsplit_once('/')
                    .map(|(p, _)| p.rsplit('/').next().unwrap_or(p))
                    .unwrap_or(&location.container)
                    .into(),
            };
            let mut configs: Vec<_> = files
                .iter()
                .filter_map(|blob| blob.name.strip_prefix(&prefix))
                .filter(|name| {
                    *name == "config.json"
                        || (name.starts_with("config.") && name.ends_with(".json"))
                })
                .map(|name| snapshot.directory.path().join(name))
                .collect();
            if let Some((name, project)) = identity::read(viewer, &mut configs) {
                run.name = name;
                if let Some(project) = project {
                    run.project = project;
                }
            }

            run.modified = files
                .iter()
                .filter_map(|b| httpdate::parse_http_date(&b.properties.modified).ok())
                .filter_map(|t| t.duration_since(UNIX_EPOCH).ok())
                .map(|d| d.as_secs_f64())
                .fold(0.0, f64::max);
            runs.push(run);
        }
        *previous = Some(snapshot);
        Ok(runs)
    }
}

fn sync_snapshot(
    previous: Option<&Snapshot>,
    prefix: &str,
    blobs: &[Blob],
    mut download: impl FnMut(&Blob, &Path) -> Result<()>,
) -> Result<Snapshot> {
    let versions: BTreeMap<_, _> = blobs
        .iter()
        .map(|b| (b.name.clone(), b.properties.etag.clone()))
        .collect();
    if let Some(old) = previous.filter(|old| old.versions == versions) {
        return Ok(Snapshot {
            directory: old.directory.clone(),
            versions,
            checked: None,
        });
    }
    let directory = Arc::new(tempfile::tempdir()?);
    for blob in blobs {
        let relative = blob
            .name
            .strip_prefix(prefix)
            .ok_or_else(|| invalid("Invalid Azure blob prefix"))?;
        if relative.is_empty()
            || relative
                .split('/')
                .any(|p| p.is_empty() || p == "." || p == "..")
            || relative.contains('\\')
        {
            return Err(invalid("Invalid Azure blob name"));
        }
        let target = directory.path().join(relative);
        std::fs::create_dir_all(target.parent().unwrap())?;
        if let Some(old) =
            previous.filter(|old| old.versions.get(&blob.name) == Some(&blob.properties.etag))
        {
            std::fs::hard_link(old.directory.path().join(relative), &target)?;
        } else {
            download(blob, &target)?;
            if target.metadata()?.len() != blob.properties.size {
                return Err(invalid(
                    "Azure blob size changed during download; refresh to retry",
                ));
            }
        }
    }
    Ok(Snapshot {
        directory,
        versions,
        checked: None,
    })
}

#[cfg(test)]
#[path = "azure_tests.rs"]
mod tests;
