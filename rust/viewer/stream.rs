use super::*;
use axum::body::{Body, Bytes};
use std::convert::Infallible;
use tokio::sync::mpsc;
use tokio_stream::wrappers::ReceiverStream;

type Sender = mpsc::Sender<std::result::Result<Bytes, Infallible>>;

fn send(sender: &Sender, value: Value) -> Result<()> {
    let mut bytes = serde_json::to_vec(&value)?;
    bytes.push(b'\n');
    sender
        .blocking_send(Ok(Bytes::from(bytes)))
        .map_err(|_| invalid("Stream disconnected"))
}

fn flush(sender: &Sender, points: &mut Vec<Point>, count: usize) -> Result<()> {
    if points.is_empty() {
        return Ok(());
    }
    for chunk in points.chunks(256) {
        let ys: Vec<Vec<Option<f64>>> = (0..count)
            .map(|index| chunk.iter().map(|point| point.ys[index]).collect())
            .collect();
        send(
            sender,
            json!({"type":"points", "x":chunk.iter().map(|point|point.x).collect::<Vec<_>>(), "ys":ys}),
        )?;
    }
    points.clear();
    Ok(())
}

fn query(log: &CachedLog, query: &HistoryQuery, metrics: &[String], sender: &Sender) -> Result<()> {
    let low = bound(query.from_step.as_deref())?;
    let high = bound(query.to_step.as_deref())?;
    let bounds = params![low.as_deref().unwrap_or(""), high.as_deref().unwrap_or("2")];
    let total: u64 = log.db.query_row(
        "SELECT count(*) FROM records WHERE sort>=?1 AND sort<?2",
        bounds,
        |row| row.get(0),
    )?;
    send(
        sender,
        json!({"type":"start", "metrics":metrics, "total":total, "warnings":log.warnings()}),
    )?;
    let axis = query.axis.as_deref().unwrap_or("step");
    let time = axis != "step";
    let origin = time_origin(log, axis)?;
    let sql = if time {
        "SELECT data FROM records WHERE sort>=?1 AND sort<?2 ORDER BY time,sort"
    } else {
        "SELECT data FROM records WHERE sort>=?1 AND sort<?2 ORDER BY sort"
    };
    let mut statement = log.db.prepare(sql)?;
    let mut rows = statement.query(bounds)?;
    let limit = query.max_points.unwrap_or(10_000) as u64;
    let buckets = (limit / (3 * metrics.len() as u64 + 2)).max(1);
    let mut bucket = Bucket::new(metrics.len());
    let mut bucket_at = 0;
    let mut points = Vec::new();
    let mut nonfinite = vec![0u64; metrics.len()];
    let mut bad_axis = 0;
    let mut at = 0;
    while let Some(row) = rows.next()? {
        if sender.is_closed() {
            return Err(invalid("Stream disconnected"));
        }
        let raw: String = row.get(0)?;
        let value: Value = serde_json::from_str(&raw)?;
        let field = if time { "_time" } else { "_step" };
        let exact = time
            || value.get(field).is_some_and(Value::is_boolean)
            || value
                .get(field)
                .and_then(Value::as_i64)
                .is_some_and(|step| step.unsigned_abs() <= 9_007_199_254_740_991);
        if let Some(x) = value.get(field).and_then(finite_number).filter(|_| exact) {
            let ys = metrics
                .iter()
                .enumerate()
                .map(|(index, metric)| {
                    let metric = value.get(metric)?;
                    let number = finite_number(metric);
                    if metric.get("$et.nonfinite").is_some()
                        || (metric.is_number() && number.is_none())
                    {
                        nonfinite[index] += 1;
                    }
                    number
                })
                .collect();
            let point = Point {
                at,
                x: x - origin,
                ys,
            };
            if total <= limit {
                points.push(point);
            } else {
                let next = at * buckets / total.max(1);
                if next != bucket_at {
                    points.extend(bucket.finish());
                    bucket = Bucket::new(metrics.len());
                    bucket_at = next;
                }
                bucket.push(point);
            }
            if points.len() >= 256 {
                flush(sender, &mut points, metrics.len())?;
            }
        } else {
            bad_axis += 1;
        }
        at += 1;
    }
    if total > limit {
        points.extend(bucket.finish());
    }
    flush(sender, &mut points, metrics.len())?;
    let mut warnings = log.warnings();
    if bad_axis > 0 {
        warnings.push(format!("{bad_axis} records have an unrepresentable chart axis; inspect Records for exact values."));
    }
    send(
        sender,
        json!({"type":"end", "nonfinite":nonfinite, "warnings":warnings}),
    )
}

pub(super) async fn history(
    State(viewer): State<Arc<Viewer>>,
    Query(query_args): Query<HistoryQuery>,
) -> Result<Response> {
    let metrics: Vec<String> = serde_json::from_str(&query_args.metrics)?;
    if metrics.is_empty() || metrics.len() > 128 || metrics.iter().any(|name| name.len() > 4096) {
        return Err(invalid("Stream requires between 1 and 128 metrics"));
    }
    if !(64..=20_000).contains(&query_args.max_points.unwrap_or(10_000)) {
        return Err(invalid("max_points must be between 64 and 20000"));
    }
    if query_args.max_points.unwrap_or(10_000) < 3 * metrics.len() + 2 {
        return Err(invalid(
            "max_points is too small for the selected metric count",
        ));
    }
    if !["step", "time", "relative"].contains(&query_args.axis.as_deref().unwrap_or("step")) {
        return Err(invalid("Unknown chart axis"));
    }
    let low = bound(query_args.from_step.as_deref())?;
    let high = bound(query_args.to_step.as_deref())?;
    if low
        .as_ref()
        .zip(high.as_ref())
        .is_some_and(|(low, high)| low >= high)
    {
        return Err(invalid("from_step must be less than to_step"));
    }
    let (sender, receiver) = mpsc::channel(2);
    tokio::task::spawn_blocking(move || {
        let result = (|| {
            let root = viewer.resolve_root(query_args.root.as_deref())?;
            let run = viewer.source_run(
                &root,
                &query_args.run,
                query_args.file.as_deref(),
                query_args.files.as_deref(),
                query_args.snapshot.as_deref(),
            )?;
            if query_args.files.is_some() || query_args.aggregation.is_some() {
                let log = aggregate::sources(&viewer, &run, &query_args, || sender.is_closed())?;
                return query(&log, &query_args, &metrics, &sender);
            }
            let (path, spans) = viewer.file(&run, query_args.file.as_deref())?;
            if spans {
                return Err(invalid("Charts require a metric source"));
            }
            viewer.with_log(&path, false, |log| {
                query(log, &query_args, &metrics, &sender)
            })
        })();
        if let Err(error) = result {
            let _ = send(&sender, json!({"type":"error", "error":error.1}));
        }
    });
    Ok((
        [
            (header::CONTENT_TYPE, "application/x-ndjson"),
            (header::HeaderName::from_static("x-accel-buffering"), "no"),
        ],
        Body::from_stream(ReceiverStream::new(receiver)),
    )
        .into_response())
}
