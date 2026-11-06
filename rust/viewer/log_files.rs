use super::LogFile;

pub(super) fn parse(name: &str) -> Option<LogFile> {
    let stem = name.strip_suffix(".jsonl")?;
    let mut parts: Vec<&str> = stem.split('.').collect();
    let kind = parts.first()?;
    if !["metrics", "spans"].contains(kind) {
        return None;
    }
    let mut rank = 0;
    if parts.len() > 1 {
        if let Some(number) = parts
            .last()?
            .strip_prefix("rank")
            .and_then(|rank| rank.parse::<u64>().ok())
        {
            rank = number;
            parts.pop();
        }
    }
    if parts.len() > 2 {
        return None;
    }
    Some(LogFile {
        name: name.into(),
        kind: parts[0].into(),
        stream: parts.get(1).map(|stream| (*stream).into()),
        rank,
    })
}
