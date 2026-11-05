use super::*;

#[derive(Default)]
struct Reduction {
    count: usize,
    scale: f64,
    sum: f64,
    min: f64,
    max: f64,
}

impl Reduction {
    fn push(&mut self, value: f64) {
        if self.count == 0 {
            self.min = value;
            self.max = value;
        } else {
            self.min = self.min.min(value);
            self.max = self.max.max(value);
        }
        let scale = value.abs();
        if scale > self.scale {
            self.sum *= self.scale / scale;
            self.scale = scale;
        }
        if self.scale > 0.0 {
            self.sum += value / self.scale;
        }
        self.count += 1;
    }

    fn value(&self, mode: &str) -> Option<f64> {
        if self.count == 0 {
            return None;
        }
        Some(match mode {
            "min" => self.min,
            "max" => self.max,
            "mean" => (self.sum / self.count as f64) * self.scale,
            _ => self.sum * self.scale,
        })
    }
}

pub(super) fn sources(
    viewer: &Viewer,
    run: &Run,
    query: &HistoryQuery,
    cancelled: impl Fn() -> bool,
) -> Result<CachedLog> {
    let files: Vec<String> = serde_json::from_str(
        query
            .files
            .as_deref()
            .ok_or_else(|| invalid("Source aggregation requires files"))?,
    )?;
    let mode = query.aggregation.as_deref().unwrap_or("");
    if query.file.is_some() || !["sum", "mean", "max", "min"].contains(&mode) {
        return Err(invalid(
            "Choose sum, mean, max or min with files, not a single file",
        ));
    }
    if files.is_empty() || files.len() > 128 {
        return Err(invalid("Select between 1 and 128 metric sources per run"));
    }
    let paths = files
        .iter()
        .map(|file| {
            let (path, spans) = viewer.file(run, Some(file))?;
            if spans {
                return Err(invalid("Aggregation requires metric sources"));
            }
            Ok(path)
        })
        .collect::<Result<Vec<_>>>()?;
    if paths.iter().collect::<BTreeSet<_>>().len() != paths.len() {
        return Err(invalid("Duplicate aggregation sources"));
    }
    let metrics: Vec<String> = serde_json::from_str(&query.metrics)?;
    if metrics.is_empty() || metrics.len() > 128 || metrics.iter().any(|metric| metric.len() > 4096)
    {
        return Err(invalid("Select between 1 and 128 metrics"));
    }
    let mut output = CachedLog::new(viewer.stopping.clone())?;
    output
        .db
        .execute_batch("CREATE TABLE source_rows(step TEXT, sort TEXT, time REAL, data TEXT);")?;
    let transaction = output.db.transaction()?;
    let mut missing_sources = 0;
    {
        let mut insert = transaction.prepare("INSERT INTO source_rows VALUES (?1,?2,?3,?4)")?;
        for path in paths {
            viewer.with_log(&path, false, |log| {
                output.corrupt += log.corrupt;
                output.surrogates |= log.surrogates;
                if !metrics.iter().any(|metric| log.metrics.contains(metric)) {
                    missing_sources += 1;
                }
                let mut statement = log.db.prepare("SELECT step,sort,time,data FROM records")?;
                let mut rows = statement.query([])?;
                while let Some(row) = rows.next()? {
                    if cancelled() {
                        return Err(invalid("Aggregation disconnected"));
                    }
                    let raw: String = row.get(3)?;
                    let value: Value = serde_json::from_str(&raw)?;
                    let values: Map<String, Value> = metrics
                        .iter()
                        .filter_map(|metric| {
                            value
                                .get(metric)
                                .map(|value| (metric.clone(), value.clone()))
                        })
                        .collect();
                    insert.execute(params![
                        row.get::<_, String>(0)?,
                        row.get::<_, String>(1)?,
                        row.get::<_, Option<f64>>(2)?,
                        serde_json::to_string(&values)?
                    ])?;
                }
                Ok(())
            })?;
        }
    }
    let mut overflow = 0;
    let mut nonfinite = 0;
    {
        let mut statement =
            transaction.prepare("SELECT step,sort,time,data FROM source_rows ORDER BY sort")?;
        let mut rows = statement.query([])?;
        let mut insert = transaction
            .prepare("INSERT INTO records(step,sort,ordinal,time,data) VALUES (?1,?2,?3,?4,?5)")?;
        let mut current: Option<(String, String)> = None;
        let mut time: Option<f64> = None;
        let mut values: Vec<Reduction> = (0..metrics.len()).map(|_| Reduction::default()).collect();
        let mut ordinal = 0i64;
        let mut flush =
            |step: &str, sort: &str, time: Option<f64>, values: &[Reduction]| -> Result<()> {
                let mut data = Map::new();
                data.insert("_step".into(), serde_json::from_str(step)?);
                if let Some(time) = time {
                    data.insert("_time".into(), Value::from(time));
                }
                for (metric, reduction) in metrics.iter().zip(values) {
                    if let Some(value) = reduction.value(mode) {
                        if value.is_finite() {
                            data.insert(metric.clone(), Value::from(value));
                        } else {
                            overflow += 1;
                        }
                    }
                }
                insert.execute(params![
                    step,
                    sort,
                    ordinal,
                    time,
                    serde_json::to_string(&data)?
                ])?;
                ordinal += 1;
                Ok(())
            };
        while let Some(row) = rows.next()? {
            if cancelled() {
                return Err(invalid("Aggregation disconnected"));
            }
            let step: String = row.get(0)?;
            let sort: String = row.get(1)?;
            if current
                .as_ref()
                .is_some_and(|(previous, _)| previous != &step)
            {
                let (previous, previous_sort) = current.as_ref().unwrap();
                flush(previous, previous_sort, time, &values)?;
                values = (0..metrics.len()).map(|_| Reduction::default()).collect();
                time = None;
            }
            current = Some((step, sort));
            if let Some(timestamp) = row.get::<_, Option<f64>>(2)? {
                time = Some(time.map_or(timestamp, |previous| previous.min(timestamp)));
            }
            let raw: String = row.get(3)?;
            let data: Value = serde_json::from_str(&raw)?;
            for (metric, reduction) in metrics.iter().zip(&mut values) {
                if let Some(value) = data.get(metric) {
                    if let Some(value) = finite_number(value) {
                        reduction.push(value);
                    } else if value.get("$et.nonfinite").is_some() || value.is_number() {
                        nonfinite += 1;
                    }
                }
            }
        }
        if let Some((step, sort)) = current {
            flush(&step, &sort, time, &values)?;
        }
    }
    transaction.execute("DROP TABLE source_rows", [])?;
    transaction.commit()?;
    if missing_sources > 0 {
        output.extra_warnings.push(format!(
            "{missing_sources} selected sources have no recorded values for the requested metrics; missing values are ignored."
        ));
    }
    if overflow > 0 {
        output.extra_warnings.push(format!(
            "{overflow} aggregated values exceeded the numeric range and were omitted."
        ));
    }
    if nonfinite > 0 {
        output.extra_warnings.push(format!(
            "{nonfinite} non-finite source observations ignored."
        ));
    }
    Ok(output)
}
