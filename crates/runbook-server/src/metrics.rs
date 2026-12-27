//! Process-wide counters on a separate, opt-in socket. No caller-controlled
//! labels. Queue counts are capped so scraping cannot scan a whole backlog.
use axum::{
    Router,
    body::Body,
    extract::State,
    http::{Method, Request, StatusCode, header},
    middleware::{self, Next},
    response::{IntoResponse, Response},
    routing::get,
};
use runbook_store_postgres::{DatabaseConfig, PostgresStore};
use std::{
    fmt::Write,
    sync::{
        Arc,
        atomic::{AtomicU64, Ordering::Relaxed},
    },
    time::{Duration, Instant, SystemTime, UNIX_EPOCH},
};
use tokio::sync::Mutex;

const METHODS: [&str; 6] = ["GET", "POST", "PUT", "PATCH", "DELETE", "OTHER"];
const CLASSES: [&str; 6] = ["1xx", "2xx", "3xx", "4xx", "5xx", "other"];
const BUCKETS: [f64; 8] = [0.01, 0.05, 0.1, 0.5, 1., 5., 30., f64::INFINITY];
#[derive(Default)]
pub(crate) struct Metrics {
    start: u64,
    active: AtomicU64,
    requests: [[AtomicU64; 6]; 6],
    buckets: [AtomicU64; 8],
    micros: AtomicU64,
    cache: Mutex<Option<(Instant, String)>>,
}
impl Metrics {
    pub fn new() -> Arc<Self> {
        Arc::new(Self {
            start: SystemTime::now()
                .duration_since(UNIX_EPOCH)
                .unwrap_or_default()
                .as_secs(),
            ..Default::default()
        })
    }
    fn record(&self, method: &str, status: u16, elapsed: Duration) {
        let class = match status / 100 {
            n @ 1..=5 => usize::from(n - 1),
            _ => 5,
        };
        let m = METHODS.iter().position(|v| *v == method).unwrap_or(5);
        self.requests[m][class].fetch_add(1, Relaxed);
        self.micros.fetch_add(elapsed.as_micros() as u64, Relaxed);
        if let Some(bucket) = BUCKETS.iter().position(|s| elapsed.as_secs_f64() <= *s) {
            self.buckets[bucket].fetch_add(1, Relaxed);
        }
    }
    fn render(&self) -> String {
        let mut out = format!(
            "# TYPE runbook_build_info gauge\nrunbook_build_info{{version=\"{}\"}} 1\n# TYPE runbook_process_start_time_seconds gauge\nrunbook_process_start_time_seconds {}\n# TYPE runbook_http_requests_in_flight gauge\nrunbook_http_requests_in_flight {}\n# TYPE runbook_http_requests_total counter\n",
            env!("CARGO_PKG_VERSION"),
            self.start,
            self.active.load(Relaxed)
        );
        for (method, counts) in METHODS.iter().zip(&self.requests) {
            for (class, value) in CLASSES.iter().zip(counts) {
                let _ = writeln!(
                    out,
                    "runbook_http_requests_total{{method=\"{method}\",status_class=\"{class}\"}} {}",
                    value.load(Relaxed)
                );
            }
        }
        out.push_str("# TYPE runbook_http_request_duration_seconds histogram\n");
        let mut count = 0;
        for (limit, number) in BUCKETS.iter().zip(&self.buckets) {
            let le = if limit.is_infinite() {
                "+Inf".to_owned()
            } else {
                limit.to_string()
            };
            count += number.load(Relaxed);
            let _ = writeln!(
                out,
                "runbook_http_request_duration_seconds_bucket{{le=\"{le}\"}} {count}"
            );
        }
        let _ = writeln!(
            out,
            "runbook_http_request_duration_seconds_count {count}\nrunbook_http_request_duration_seconds_sum {}",
            self.micros.load(Relaxed) as f64 / 1e6
        );
        out
    }
    pub fn observe(self: &Arc<Self>, app: Router) -> Router {
        app.layer(middleware::from_fn_with_state(self.clone(), observe))
    }
    pub fn router(self: &Arc<Self>, db: DatabaseConfig) -> Router {
        Router::new()
            .route("/metrics", get(scrape))
            .with_state((self.clone(), db))
    }
}
struct Active<'a>(&'a AtomicU64);
impl Drop for Active<'_> {
    fn drop(&mut self) {
        self.0.fetch_sub(1, Relaxed);
    }
}
async fn observe(
    State(metrics): State<Arc<Metrics>>,
    request: Request<Body>,
    next: Next,
) -> Response {
    let method = request.method().clone();
    let started = Instant::now();
    metrics.active.fetch_add(1, Relaxed);
    let _active = Active(&metrics.active);
    let result = next.run(request).await;
    metrics.record(method.as_str(), result.status().as_u16(), started.elapsed());
    result
}
async fn scrape(
    State((metrics, db)): State<(Arc<Metrics>, DatabaseConfig)>,
    method: Method,
) -> Response {
    if method != Method::GET {
        return StatusCode::METHOD_NOT_ALLOWED.into_response();
    }
    let mut cache = metrics.cache.lock().await;
    if cache
        .as_ref()
        .is_none_or(|(stamp, _)| stamp.elapsed() >= Duration::from_secs(15))
    {
        let values = tokio::time::timeout(Duration::from_secs(3), queues(&db))
            .await
            .unwrap_or_default();
        *cache = Some((Instant::now(), values));
    }
    let mut body = metrics.render();
    if let Some((_, values)) = &*cache {
        body.push_str(values)
    }
    (
        [(
            header::CONTENT_TYPE,
            "text/plain; version=0.0.4; charset=utf-8",
        )],
        body,
    )
        .into_response()
}
async fn queues(db: &DatabaseConfig) -> String {
    let mut out = String::new();
    let Ok(store) = PostgresStore::connect(db).await else {
        return out;
    };
    let c = store.client();
    if c.batch_execute("SET statement_timeout='450ms'")
        .await
        .is_err()
    {
        return out;
    }
    for (name, table, column, condition) in [
        (
            "runner_steps_ready",
            "runner_ready_steps",
            "ready_at_ms",
            "true",
        ),
        (
            "webhook_deliveries_due",
            "webhook_delivery",
            "next_attempt_at_ms",
            "state='pending' AND target_kind='url' AND (lease_deadline_at_ms IS NULL OR lease_deadline_at_ms<=clock.ms)",
        ),
        (
            "emails_due",
            "email_delivery",
            "next_attempt_at_ms",
            "state='pending' AND (lease_until_ms IS NULL OR lease_until_ms<=clock.ms)",
        ),
        ("analytics_due", "analytics_due", "due_ms", "true"),
    ] {
        let sql=format!("WITH clock AS (SELECT floor(extract(epoch FROM statement_timestamp())*1000)::bigint ms)
       SELECT count(*),coalesce(max(age),0)::float8 FROM (
         SELECT (clock.ms::numeric-{column})/1000 AS age FROM runbook.{table},clock
         WHERE {column}<=clock.ms AND {condition} ORDER BY {column} LIMIT 100000) due");
        if let Ok(row) = c.query_one(&sql, &[]).await {
            let count: i64 = row.get(0);
            let age: f64 = row.get(1);
            let _ = writeln!(
                out,
                "# TYPE runbook_{name} gauge\nrunbook_{name} {count}\n# TYPE runbook_{name}_oldest_age_seconds gauge\nrunbook_{name}_oldest_age_seconds {age}"
            );
        }
    }
    out
}

#[cfg(test)]
mod tests {
    use super::*;
    use tower::ServiceExt;

    #[tokio::test]
    async fn concurrent_requests_contribute_once_to_the_histogram() {
        let metrics = Metrics::new();
        let app = metrics.observe(Router::new().route("/", get(|| async { StatusCode::OK })));
        let mut tasks = tokio::task::JoinSet::new();
        for _ in 0..32 {
            tasks.spawn(app.clone().oneshot(Request::new(Body::empty())));
        }
        while let Some(response) = tasks.join_next().await {
            assert_eq!(response.unwrap().unwrap().status(), StatusCode::OK);
        }
        let body = metrics.render();
        assert!(body.contains(r#"method="GET",status_class="2xx"} 32"#));
        assert!(body.contains("runbook_http_request_duration_seconds_count 32"));
        assert!(body.contains("runbook_http_requests_in_flight 0"));
    }

    #[tokio::test]
    async fn methods_are_bounded_and_listener_is_isolated() {
        let metrics = Metrics::new();
        let main = metrics.observe(Router::new().fallback(|| async { StatusCode::NOT_FOUND }));
        let call = |method: &str, url: &str| {
            Request::builder()
                .method(method)
                .uri(url)
                .body(Body::empty())
                .unwrap()
        };
        assert_eq!(
            main.clone()
                .oneshot(call("SECRET", "/private-tenant"))
                .await
                .unwrap()
                .status(),
            404
        );
        assert_eq!(
            main.oneshot(call("GET", "/metrics"))
                .await
                .unwrap()
                .status(),
            404
        );
        let db =
            DatabaseConfig::from_values(Some("postgres://unused@127.0.0.1:1/unused".into()), None)
                .unwrap();
        let scrape = metrics.router(db);
        for (method, path, status) in [
            ("GET", "/v1/me", 404),
            ("HEAD", "/metrics", 405),
            ("POST", "/metrics", 405),
            ("GET", "/metrics", 200),
        ] {
            assert_eq!(
                scrape
                    .clone()
                    .oneshot(call(method, path))
                    .await
                    .unwrap()
                    .status(),
                status
            );
        }
        let body = metrics.render();
        assert!(body.contains("method=\"OTHER\",status_class=\"4xx\"} 1"));
        assert!(body.contains("le=\"+Inf\"} 2"));
        assert!(!body.contains("SECRET") && !body.contains("tenant"));
        assert!(body.contains("runbook_http_requests_in_flight 0"));
    }
}

#[cfg(test)]
use crate::test_database as database;

#[tokio::test]
#[ignore = "requires DATABASE_URL; owned databases only"]
async fn all_queue_queries_work_on_the_migrated_schema() {
    let mut db = database::TestDatabase::create_from_env().await.unwrap();
    let mut cfg = crate::config::ServerConfig::new(
        db.config().clone(),
        "https://example.test",
        "127.0.0.1:0",
    )
    .unwrap();
    cfg.migrate_on_start = true;
    let listeners = crate::http::Listeners::bind(&mut cfg).await.unwrap();
    assert!(listeners.metrics.is_none());
    cfg.metrics_listen = Some(listeners.main.local_addr().unwrap());
    assert!(crate::http::Listeners::bind(&mut cfg).await.is_err());
    cfg.metrics_listen = Some("127.0.0.1:0".parse().unwrap());
    let separate = crate::http::Listeners::bind(&mut cfg).await.unwrap();
    assert_ne!(
        separate.main.local_addr().unwrap(),
        separate.metrics.unwrap().0.local_addr().unwrap()
    );
    let body = queues(db.config()).await;
    db.cleanup().await.unwrap();
    for name in [
        "runner_steps_ready",
        "webhook_deliveries_due",
        "emails_due",
        "analytics_due",
    ] {
        assert!(body.contains(&format!("runbook_{name} 0\n")), "{body}");
        assert!(
            body.contains(&format!("runbook_{name}_oldest_age_seconds 0\n")),
            "{body}"
        );
    }
}
