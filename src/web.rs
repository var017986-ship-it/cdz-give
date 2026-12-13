use std::collections::HashMap;
use std::net::SocketAddr;
use std::sync::Arc;
use std::time::{Duration, Instant, SystemTime, UNIX_EPOCH};

use axum::body::Bytes;
use axum::extract::{ConnectInfo, DefaultBodyLimit, Path, Query, Request, State};
use axum::http::{header, HeaderMap, HeaderValue, Method, StatusCode};
use axum::middleware::{self, Next};
use axum::response::{IntoResponse, Response};
use axum::routing::{delete, get, post};
use axum::{Json, Router};
use base64::Engine as _;
use serde::{Deserialize, Serialize};
use serde_json::json;

use crate::error::AppError;
use crate::service::{self, Ctx, ExtTabStatus};
use crate::store::{
    constant_time_eq, is_valid_token_id, sha256_hex, AdminPatch, Answer, SharedSheet, SheetItem,
};
use crate::telegram;

const INDEX_HTML: &str = include_str!("../public/index.html");
const PRIVACY_HTML: &str = include_str!("../public/privacy.html");
const TERMS_HTML: &str = include_str!("../public/terms.html");
const LEGAL_JS: &str = include_str!("../public/legal.js");
const STYLES_CSS: &str = include_str!("../public/styles.css");
const PROJECT_CSS: &str = include_str!("../public/project.css");
const APP_JS: &str = include_str!("../public/app.js");
const ADMIN_HTML: &str = include_str!("../public/admin.html");
const ADMIN_JS: &str = include_str!("../public/admin.js");
const SHEET_JS: &str = include_str!("../public/sheet.js");
const EXTENSION_HTML: &str = include_str!("../public/extension.html");
const EXTENSION_ZIP: &[u8] = include_bytes!("../public/cdz-extension.zip");
const MANIFEST_JSON: &str = include_str!("../public/manifest.webmanifest");
const SW_JS: &str = include_str!("../public/sw.js");
const ICON_SVG: &str = include_str!("../public/icon.svg");

struct Bucket {
    count: u32,
    reset_at: Instant,
}

struct Limits {
    per_ip: u32,
    buckets: HashMap<String, Bucket>,
}

impl Limits {
    fn new(per_ip: u32) -> Self {
        Self {
            per_ip,
            buckets: HashMap::new(),
        }
    }

    fn cleanup(&mut self, now: Instant) {
        if self.buckets.len() > 4096 {
            self.buckets.retain(|_, bucket| bucket.reset_at > now);
        }
    }

    fn peek(&mut self, key: &str) -> Result<u32, u64> {
        let now = Instant::now();
        self.cleanup(now);
        match self.buckets.get_mut(key) {
            Some(bucket) => {
                if bucket.reset_at <= now {
                    bucket.count = 0;
                    bucket.reset_at = now + Duration::from_secs(24 * 60 * 60);
                }
                if bucket.count >= self.per_ip {
                    return Err(bucket.reset_at.saturating_duration_since(now).as_secs());
                }
                Ok(self.per_ip - bucket.count)
            }
            None => {
                if self.per_ip == 0 {
                    Err(24 * 60 * 60)
                } else {
                    Ok(self.per_ip)
                }
            }
        }
    }

    fn consume(&mut self, key: &str) -> u32 {
        let now = Instant::now();
        self.cleanup(now);
        let bucket = self.buckets.entry(key.to_string()).or_insert_with(|| Bucket {
            count: 0,
            reset_at: now + Duration::from_secs(24 * 60 * 60),
        });
        if bucket.reset_at <= now {
            bucket.count = 0;
            bucket.reset_at = now + Duration::from_secs(24 * 60 * 60);
        }
        bucket.count = bucket.count.saturating_add(1);
        self.per_ip.saturating_sub(bucket.count)
    }

    fn remaining(&mut self, key: &str) -> u32 {
        let now = Instant::now();
        match self.buckets.get_mut(key) {
            Some(bucket) => {
                if bucket.reset_at <= now {
                    bucket.count = 0;
                    bucket.reset_at = now + Duration::from_secs(24 * 60 * 60);
                }
                self.per_ip.saturating_sub(bucket.count)
            }
            None => self.per_ip,
        }
    }
}

struct WindowBucket {
    count: u32,
    reset_at: Instant,
}

/// Reserve before awaiting a provider; cancellation and errors refund this window.
struct DailyPermit<'a> {
    limits: &'a std::sync::Mutex<Limits>,
    ip: String,
    window: Instant,
    committed: bool,
}

impl<'a> DailyPermit<'a> {
    fn reserve(limits: &'a std::sync::Mutex<Limits>, ip: &str) -> Result<Self, AppError> {
        let mut guard = limits.lock().unwrap();
        if guard.peek(ip).is_err() {
            return Err(AppError::new(429, "rate_limited", "Дневной лимит ИИ исчерпан."));
        }
        guard.consume(ip);
        let window = guard.buckets.get(ip).unwrap().reset_at;
        Ok(Self { limits, ip: ip.to_string(), window, committed: false })
    }
    fn commit(&mut self) { self.committed = true; }
}

impl Drop for DailyPermit<'_> {
    fn drop(&mut self) {
        if !self.committed {
            if let Ok(mut guard) = self.limits.lock() {
                if let Some(bucket) = guard.buckets.get_mut(&self.ip) {
                    if bucket.reset_at == self.window { bucket.count = bucket.count.saturating_sub(1); }
                }
            }
        }
    }
}

struct WindowLimits {
    max_hits: u32,
    window: Duration,
    buckets: HashMap<String, WindowBucket>,
}

impl WindowLimits {
    fn new(max_hits: u32, window_secs: u64) -> Self {
        Self {
            max_hits,
            window: Duration::from_secs(window_secs),
            buckets: HashMap::new(),
        }
    }

    fn cleanup(&mut self, now: Instant) {
        if self.buckets.len() > 4096 {
            self.buckets.retain(|_, b| b.reset_at > now);
        }
    }

    fn peek_ok(&mut self, key: &str) -> Result<(), u64> {
        let now = Instant::now();
        self.cleanup(now);
        if let Some(b) = self.buckets.get_mut(key) {
            if b.reset_at <= now {
                b.count = 0;
                b.reset_at = now + self.window;
            }
            if b.count >= self.max_hits {
                return Err(b.reset_at.saturating_duration_since(now).as_secs().max(1));
            }
        }
        Ok(())
    }

    fn hit(&mut self, key: &str) -> Result<u32, u64> {
        let now = Instant::now();
        self.cleanup(now);
        let b = self.buckets.entry(key.to_string()).or_insert_with(|| WindowBucket {
            count: 0,
            reset_at: now + self.window,
        });
        if b.reset_at <= now {
            b.count = 0;
            b.reset_at = now + self.window;
        }
        if b.count >= self.max_hits {
            return Err(b.reset_at.saturating_duration_since(now).as_secs().max(1));
        }
        b.count = b.count.saturating_add(1);
        Ok(self.max_hits.saturating_sub(b.count))
    }

    fn record_only(&mut self, key: &str) {
        let _ = self.hit(key);
    }

    fn clear(&mut self, key: &str) {
        self.buckets.remove(key);
    }
}

struct WebState {
    ctx: Ctx,
    limits: std::sync::Mutex<Limits>,
    correction_limits: std::sync::Mutex<Limits>,
    feedback_limits: std::sync::Mutex<WindowLimits>,
    sheet_limits: std::sync::Mutex<WindowLimits>,
    pair_limits: std::sync::Mutex<WindowLimits>,
    ext_poll_limits: std::sync::Mutex<WindowLimits>,
    ext_push_limits: std::sync::Mutex<WindowLimits>,
    admin_fail_limits: std::sync::Mutex<WindowLimits>,
    solve_burst_limits: std::sync::Mutex<WindowLimits>,
    vault_fail_limits: std::sync::Mutex<WindowLimits>,
    global_limits: std::sync::Mutex<WindowLimits>,
}

#[derive(Deserialize)]
struct SolveRequest {
    #[serde(default)]
    image: String,
    #[serde(default)]
    text: String,
    #[serde(default)]
    hint: String,
    #[serde(default)]
    task_image: String,
}

#[derive(Deserialize)]
struct FeedbackRequest {
    id: u64,
    #[serde(default)]
    helpful: bool,
    #[serde(default)]
    action_token: String,
}

#[derive(Deserialize)]
struct RetryRequest {
    id: u64,
    #[serde(default)]
    action_token: String,
}

#[derive(Deserialize)]
struct CorrectRequest {
    id: u64,
    #[serde(default)]
    action_token: String,
    answer: String,
    #[serde(default)]
    answer_indexes: Vec<usize>,
    #[serde(default)]
    explanation: Option<String>,
}

#[derive(Deserialize)]
struct SheetRequest {
    #[serde(default)]
    code: Option<String>,
    #[serde(default)]
    title: String,
    #[serde(default)]
    source_label: String,
    #[serde(default)]
    items: Vec<SheetItem>,
}

#[derive(Deserialize)]
struct PairClaimRequest {
    pair_code: String,
    claim_token: String,
}

#[derive(Deserialize)]
struct ExtPollRequest {
    #[serde(default)]
    page_title: String,
    #[serde(default)]
    mode: String,
    #[serde(default)]
    active_task: Option<u32>,
    #[serde(default)]
    total_tasks: usize,
    #[serde(default)]
    solved_count: usize,
    #[serde(default)]
    busy: bool,
    #[serde(default)]
    sheet_code: String,
}

#[derive(Deserialize)]
struct ExtPushRequest {
    #[serde(default)]
    kind: String,
    #[serde(default)]
    task_num: Option<u32>,
    #[serde(default)]
    subject: String,
    #[serde(default)]
    question: String,
    #[serde(default)]
    answer: String,
    #[serde(default)]
    explanation: String,
    #[serde(default)]
    sheet_code: String,
    #[serde(default)]
    total_tasks: usize,
    #[serde(default)]
    busy: bool,
}

#[derive(Deserialize)]
struct AdminQuery {
    #[serde(default)]
    status: Option<String>,
    #[serde(default)]
    q: Option<String>,
    #[serde(default)]
    limit: Option<usize>,
}

#[derive(Serialize)]
struct Meta {
    bot_username: String,
    ai_ready: bool,
    bot_ready: bool,
    daily_limit: u32,
    remaining_limit: u32,
}

fn client_ip(headers: &HeaderMap, addr: Option<SocketAddr>) -> String {
    let from_loopback = addr.map(|socket| socket.ip().is_loopback()).unwrap_or(false);
    if from_loopback {
        if std::env::var("TRUST_CF_HEADERS").ok().as_deref() == Some("1") {
            if let Some(cf_ip) = headers
                .get("cf-connecting-ip")
                .and_then(|value| value.to_str().ok())
                .map(str::trim)
                .filter(|part| !part.is_empty() && part.len() <= 64)
            {
                return cf_ip.to_string();
            }
        }
        if let Some(forwarded) = headers
            .get("x-forwarded-for")
            .and_then(|value| value.to_str().ok())
        {
            if let Some(last) = forwarded
                .split(',')
                .rev()
                .map(str::trim)
                .find(|part| !part.is_empty())
            {
                return last.to_string();
            }
        }
        if let Some(real_ip) = headers
            .get("x-real-ip")
            .and_then(|value| value.to_str().ok())
            .map(str::trim)
            .filter(|part| !part.is_empty())
        {
            return real_ip.to_string();
        }
    }

    addr.map(|socket| socket.ip().to_string())
        .unwrap_or_else(|| "unknown".to_string())
}

fn check_window_limit(
    limits: &std::sync::Mutex<WindowLimits>,
    key: &str,
    message: &str,
) -> Result<(), AppError> {
    let mut guard = limits.lock().unwrap();
    match guard.hit(key) {
        Ok(_) => Ok(()),
        Err(secs) => Err(AppError::new(
            429,
            "rate_limited",
            format!("{message} Повторите через {secs} с."),
        )),
    }
}

fn check_peek_limit(limits: &std::sync::Mutex<Limits>, ip: &str) -> Result<u32, AppError> {
    let mut guard = limits.lock().unwrap();
    match guard.peek(ip) {
        Ok(rem) => Ok(rem),
        Err(retry_after) => {
            let hours = (retry_after / 3600).max(1);
            Err(AppError::new(
                429,
                "rate_limited",
                format!(
                    "Дневной лимит новых решений ИИ исчерпан. Готовые ответы из базы работают без ограничений. Попробуйте через {hours} ч."
                ),
            ))
        }
    }
}

fn data_url(input: &str) -> Result<(Vec<u8>, String), AppError> {
    let trimmed = input.trim();
    let (meta, payload) = trimmed
        .split_once(";base64,")
        .ok_or_else(|| AppError::new(400, "bad_image", "Загрузите картинку (PNG, JPG или WEBP)."))?;

    let mime = meta
        .strip_prefix("data:")
        .filter(|mime| matches!(*mime, "image/png" | "image/jpeg" | "image/webp"))
        .ok_or_else(|| AppError::new(400, "bad_image", "Загрузите картинку (PNG, JPG или WEBP)."))?;

    let cleaned: String = payload.chars().filter(|ch| !ch.is_whitespace()).collect();
    let bytes = base64::engine::general_purpose::STANDARD
        .decode(cleaned.as_bytes())
        .map_err(|_| AppError::new(400, "bad_image", "Не удалось прочитать картинку."))?;

    if bytes.is_empty() {
        return Err(AppError::new(400, "bad_image", "Не удалось прочитать картинку."));
    }
    let valid_magic = match mime {
        "image/png" => bytes.starts_with(b"\x89PNG\r\n\x1a\n"),
        "image/jpeg" => bytes.starts_with(b"\xff\xd8\xff"),
        "image/webp" => bytes.starts_with(b"RIFF") && bytes.get(8..12) == Some(b"WEBP"),
        _ => false,
    };
    if !valid_magic { return Err(AppError::new(400, "bad_image", "Содержимое файла не соответствует формату изображения.")); }
    Ok((bytes, mime.to_string()))
}

async fn health() -> impl IntoResponse {
    Json(json!({ "ok": true }))
}

async fn index() -> Response {
    (
        [
            (header::CONTENT_TYPE, "text/html; charset=utf-8"),
            (header::CACHE_CONTROL, "no-cache"),
            (header::X_CONTENT_TYPE_OPTIONS, "nosniff"),
            (header::REFERRER_POLICY, "same-origin"),
        ],
        INDEX_HTML,
    )
        .into_response()
}

fn legal_document(html: &'static str) -> Response {
    (
        [
            (header::CONTENT_TYPE, "text/html; charset=utf-8"),
            (header::CACHE_CONTROL, "no-cache"),
            (header::X_CONTENT_TYPE_OPTIONS, "nosniff"),
            (header::REFERRER_POLICY, "same-origin"),
        ],
        html,
    )
        .into_response()
}

async fn privacy_page() -> Response {
    legal_document(PRIVACY_HTML)
}

async fn terms_page() -> Response {
    legal_document(TERMS_HTML)
}

async fn legal_script() -> Response {
    (
        [
            (header::CONTENT_TYPE, "text/javascript; charset=utf-8"),
            (header::CACHE_CONTROL, "no-cache"),
            (header::X_CONTENT_TYPE_OPTIONS, "nosniff"),
        ],
        LEGAL_JS,
    )
        .into_response()
}

async fn admin_page() -> Response {
    (
        [
            (header::CONTENT_TYPE, "text/html; charset=utf-8"),
            (header::CACHE_CONTROL, "no-cache"),
            (header::X_CONTENT_TYPE_OPTIONS, "nosniff"),
            (header::REFERRER_POLICY, "same-origin"),
            (
                header::HeaderName::from_static("x-robots-tag"),
                "noindex, nofollow",
            ),
        ],
        ADMIN_HTML,
    )
        .into_response()
}

async fn extension_page() -> Response {
    (
        [
            (header::CONTENT_TYPE, "text/html; charset=utf-8"),
            (header::CACHE_CONTROL, "no-cache"),
            (header::X_CONTENT_TYPE_OPTIONS, "nosniff"),
            (header::REFERRER_POLICY, "same-origin"),
        ],
        EXTENSION_HTML,
    )
        .into_response()
}

async fn extension_zip() -> Response {
    (
        [
            (header::CONTENT_TYPE, "application/zip"),
            (
                header::CONTENT_DISPOSITION,
                "attachment; filename=\"cdz-extension.zip\"",
            ),
            (header::CACHE_CONTROL, "public, max-age=300"),
            (header::X_CONTENT_TYPE_OPTIONS, "nosniff"),
        ],
        EXTENSION_ZIP,
    )
        .into_response()
}

async fn styles() -> Response {
    (
        [
            (header::CONTENT_TYPE, "text/css; charset=utf-8"),
            (header::CACHE_CONTROL, "public, max-age=300"),
            (header::X_CONTENT_TYPE_OPTIONS, "nosniff"),
        ],
        STYLES_CSS,
    )
        .into_response()
}

async fn project_styles() -> Response {
    (
        [
            (header::CONTENT_TYPE, "text/css; charset=utf-8"),
            (header::CACHE_CONTROL, "public, max-age=300"),
            (header::X_CONTENT_TYPE_OPTIONS, "nosniff"),
        ],
        PROJECT_CSS,
    )
        .into_response()
}

fn javascript(body: &'static str) -> Response {
    ([(header::CONTENT_TYPE, "text/javascript; charset=utf-8"), (header::CACHE_CONTROL, "public, max-age=300"), (header::X_CONTENT_TYPE_OPTIONS, "nosniff")], body).into_response()
}

async fn admin_script() -> Response { javascript(ADMIN_JS) }
async fn sheet_script() -> Response { javascript(SHEET_JS) }

async fn project_asset(Path(file): Path<String>) -> Response {
    match crate::assets::project(&file) {
        Some((mime, bytes)) => ([(header::CONTENT_TYPE, mime), (header::CACHE_CONTROL, "public, max-age=86400"), (header::X_CONTENT_TYPE_OPTIONS, "nosniff")], bytes).into_response(),
        None => not_found().await,
    }
}

async fn vendor_asset(Path(file): Path<String>) -> Response {
    match crate::assets::katex(&file) {
        Some((mime, bytes)) => ([(header::CONTENT_TYPE, mime), (header::CACHE_CONTROL, "public, max-age=86400"), (header::X_CONTENT_TYPE_OPTIONS, "nosniff")], bytes).into_response(),
        None => not_found().await,
    }
}

async fn script() -> Response {
    (
        [
            (header::CONTENT_TYPE, "text/javascript; charset=utf-8"),
            (header::CACHE_CONTROL, "public, max-age=300"),
            (header::X_CONTENT_TYPE_OPTIONS, "nosniff"),
        ],
        APP_JS,
    )
        .into_response()
}

async fn manifest() -> Response {
    (
        [
            (
                header::CONTENT_TYPE,
                "application/manifest+json; charset=utf-8",
            ),
            (header::CACHE_CONTROL, "public, max-age=3600"),
            (header::X_CONTENT_TYPE_OPTIONS, "nosniff"),
        ],
        MANIFEST_JSON,
    )
        .into_response()
}

async fn service_worker() -> Response {
    (
        [
            (header::CONTENT_TYPE, "text/javascript; charset=utf-8"),
            (header::CACHE_CONTROL, "no-cache"),
            (header::HeaderName::from_static("service-worker-allowed"), "/"),
            (header::X_CONTENT_TYPE_OPTIONS, "nosniff"),
        ],
        SW_JS,
    )
        .into_response()
}

async fn icon_svg() -> Response {
    (
        [
            (header::CONTENT_TYPE, "image/svg+xml; charset=utf-8"),
            (header::CACHE_CONTROL, "public, max-age=86400"),
            (header::X_CONTENT_TYPE_OPTIONS, "nosniff"),
        ],
        ICON_SVG,
    )
        .into_response()
}

async fn meta(
    State(state): State<Arc<WebState>>,
    ConnectInfo(addr): ConnectInfo<SocketAddr>,
    headers: HeaderMap,
) -> impl IntoResponse {
    let ip = client_ip(&headers, Some(addr));
    let remaining_limit = state.limits.lock().unwrap().remaining(&ip);
    Json(Meta {
        bot_username: state.ctx.config.bot_username.clone(),
        ai_ready: state.ctx.config.ai_ready(),
        bot_ready: !state.ctx.config.bot_token.is_empty(),
        daily_limit: state.ctx.config.daily_per_ip,
        remaining_limit,
    })
}

async fn solve(
    State(state): State<Arc<WebState>>,
    ConnectInfo(addr): ConnectInfo<SocketAddr>,
    headers: HeaderMap,
    body: Bytes,
) -> Result<Json<service::SolveResult>, AppError> {
    let ip = client_ip(&headers, Some(addr));
    check_window_limit(
        &state.solve_burst_limits,
        &ip,
        "Слишком частые запросы. Подождите немного.",
    )?;
    let request: SolveRequest = serde_json::from_slice(&body)
        .map_err(|_| AppError::new(400, "bad_json", "Некорректный JSON в запросе"))?;

    let mut permit = None;
    let clean_task_img = crate::store::sanitize_task_image(&request.task_image);
    let mut result = if !request.text.trim().is_empty() {
        if let Some(cached) =
            service::lookup_text_cache(&state.ctx, &request.text, &clean_task_img, "web")?
        {
            cached
        } else {
            permit = Some(DailyPermit::reserve(&state.limits, &ip)?);
            service::solve_text(&state.ctx, &request.text, &clean_task_img, "web").await?
        }
    } else {
        let (image, mime) = data_url(&request.image)?;
        if let Some(cached) =
            service::lookup_image_cache(&state.ctx, &image, &clean_task_img, "web")?
        {
            cached
        } else {
            permit = Some(DailyPermit::reserve(&state.limits, &ip)?);
            service::solve_image(&state.ctx, &image, &mime, &request.hint, &clean_task_img, "web")
                .await?
        }
    };

    if !result.cached { if let Some(reserved) = permit.as_mut() { reserved.commit(); } }
    drop(permit);
    let remaining = state.limits.lock().unwrap().remaining(&ip);
    result.remaining_limit = Some(remaining);

    Ok(Json(result))
}

async fn retry(
    State(state): State<Arc<WebState>>,
    ConnectInfo(addr): ConnectInfo<SocketAddr>,
    headers: HeaderMap,
    Json(request): Json<RetryRequest>,
) -> Result<Json<service::SolveResult>, AppError> {
    let ip = client_ip(&headers, Some(addr));
    check_window_limit(
        &state.solve_burst_limits,
        &ip,
        "Слишком частые запросы на перерешивание.",
    )?;
    if !service::verify_action_token(&state.ctx, request.id, &request.action_token) {
        return Err(AppError::new(
            403,
            "forbidden",
            "Недействительный токен действия",
        ));
    }
    let mut permit = DailyPermit::reserve(&state.limits, &ip)?;

    let mut result = service::retry_answer(&state.ctx, request.id, "web").await?;
    permit.commit();
    result.remaining_limit = Some(state.limits.lock().unwrap().remaining(&ip));
    Ok(Json(result))
}

async fn feedback(
    State(state): State<Arc<WebState>>,
    ConnectInfo(addr): ConnectInfo<SocketAddr>,
    headers: HeaderMap,
    Json(request): Json<FeedbackRequest>,
) -> Result<Json<serde_json::Value>, AppError> {
    let ip = client_ip(&headers, Some(addr));
    check_window_limit(&state.feedback_limits, &ip, "Слишком много оценок за час.")?;
    if !service::verify_action_token(&state.ctx, request.id, &request.action_token) {
        return Err(AppError::new(
            403,
            "forbidden",
            "Недействительный токен действия",
        ));
    }
    let answer = service::feedback(&state.ctx, request.id, request.helpful)?;
    Ok(Json(json!({
        "ok": true,
        "status": answer.status,
        "saved_to_db": answer.is_cached(),
    })))
}

async fn correct(
    State(state): State<Arc<WebState>>,
    ConnectInfo(addr): ConnectInfo<SocketAddr>,
    headers: HeaderMap,
    Json(request): Json<CorrectRequest>,
) -> Result<Json<serde_json::Value>, AppError> {
    let ip = client_ip(&headers, Some(addr));
    check_peek_limit(&state.correction_limits, &ip)?;
    if !service::verify_action_token(&state.ctx, request.id, &request.action_token) {
        return Err(AppError::new(
            403,
            "forbidden",
            "Недействительный токен действия",
        ));
    }

    let res = service::correct_answer(
        &state.ctx,
        request.id,
        &request.answer,
        request.answer_indexes,
        request.explanation.as_deref(),
    )?;
    state.correction_limits.lock().unwrap().consume(&ip);

    Ok(Json(json!({
        "ok": true,
        "answer": service::public_answer(&state.ctx, &res.answer),
        "saved_to_db": res.saved_to_db,
        "created_suggestion": res.created_suggestion,
    })))
}

#[cfg(test)]
pub fn slugify(text: &str) -> String {
    let mut out = String::new();
    let mut last_dash = true;
    for ch in text.chars() {
        let lower = ch.to_lowercase().next().unwrap_or(ch);
        let mapped = match lower {
            'а' => "a",
            'б' => "b",
            'в' => "v",
            'г' => "g",
            'д' => "d",
            'е' | 'ё' => "e",
            'ж' => "zh",
            'з' => "z",
            'и' | 'й' => "i",
            'к' => "k",
            'л' => "l",
            'м' => "m",
            'н' => "n",
            'о' => "o",
            'п' => "p",
            'р' => "r",
            'с' => "s",
            'т' => "t",
            'у' => "u",
            'ф' => "f",
            'х' => "kh",
            'ц' => "ts",
            'ч' => "ch",
            'ш' => "sh",
            'щ' => "shch",
            'ъ' | 'ь' => continue,
            'ы' => "y",
            'э' => "e",
            'ю' => "yu",
            'я' => "ya",
            c if c.is_ascii_alphanumeric() => {
                if out.len() < 64 {
                    out.push(c);
                    last_dash = false;
                }
                continue;
            }
            _ => {
                if !last_dash && out.len() < 64 {
                    out.push('-');
                    last_dash = true;
                }
                continue;
            }
        };
        if out.len() + mapped.len() <= 64 {
            out.push_str(mapped);
            last_dash = false;
        } else {
            break;
        }
    }
    out.trim_matches('-').to_string()
}

fn escape_html(value: &str) -> String {
    value
        .replace('&', "&amp;")
        .replace('<', "&lt;")
        .replace('>', "&gt;")
        .replace('"', "&quot;")
        .replace('\'', "&#39;")
}

#[cfg(test)]
pub fn safe_json_ld(value: &serde_json::Value) -> String {
    serde_json::to_string(value)
        .unwrap_or_else(|_| "{}".to_string())
        .replace("</", r"<\/")
        .replace("<!--", r"<\!--")
}

async fn sitemap(State(state): State<Arc<WebState>>) -> Response {
    let site = state.ctx.config.public_url.trim_end_matches('/');
    let mut xml = String::from("<?xml version=\"1.0\" encoding=\"UTF-8\"?>\n");
    xml.push_str("<urlset xmlns=\"http://www.sitemaps.org/schemas/sitemap/0.9\">\n");
    xml.push_str(&format!(
        "  <url><loc>{}</loc><changefreq>daily</changefreq><priority>1.0</priority></url>\n",
        escape_html(&format!("{site}/"))
    ));
    xml.push_str(&format!(
        "  <url><loc>{}</loc><changefreq>weekly</changefreq><priority>0.8</priority></url>\n",
        escape_html(&format!("{site}/extension"))
    ));
    xml.push_str("</urlset>\n");
    (
        [
            (header::CONTENT_TYPE, "application/xml; charset=utf-8"),
            (header::CACHE_CONTROL, "public, max-age=300"),
        ],
        xml,
    )
        .into_response()
}

async fn robots(State(state): State<Arc<WebState>>) -> Response {
    let site = state.ctx.config.public_url.trim_end_matches('/');
    let body = format!(
        "User-agent: *\nAllow: /\nDisallow: /api/\nDisallow: /s/\nSitemap: {site}/sitemap.xml\n"
    );
    (
        [
            (header::CONTENT_TYPE, "text/plain; charset=utf-8"),
            (header::CACHE_CONTROL, "public, max-age=3600"),
        ],
        body,
    )
        .into_response()
}

async fn not_found() -> Response {
    (
        StatusCode::NOT_FOUND,
        Json(json!({ "error": "Не найдено", "code": "not_found" })),
    )
        .into_response()
}

fn check_admin_token(ctx: &Ctx, headers: &HeaderMap) -> Result<(), AppError> {
    if ctx.config.admin_token.is_empty() {
        return Err(AppError::new(403, "forbidden", "Админ-токен не настроен"));
    }
    let bearer = headers
        .get(header::AUTHORIZATION)
        .and_then(|value| value.to_str().ok())
        .and_then(|value| value.strip_prefix("Bearer "))
        .map(str::trim);
    let header_token = headers
        .get("x-admin-token")
        .and_then(|value| value.to_str().ok())
        .map(str::trim);

    let candidate = bearer
        .or(header_token)
        .filter(|token| !token.is_empty())
        .unwrap_or("");

    if candidate.is_empty()
        || !constant_time_eq(ctx.config.admin_token.as_bytes(), candidate.as_bytes())
    {
        return Err(AppError::new(403, "forbidden", "Неверный админ-токен"));
    }
    Ok(())
}

fn check_admin_ip(state: &WebState, headers: &HeaderMap, ip: &str) -> Result<(), AppError> {
    {
        let mut guard = state.admin_fail_limits.lock().unwrap();
        if let Err(secs) = guard.peek_ok(ip) {
            return Err(AppError::new(
                429,
                "rate_limited",
                format!("Слишком много неверных попыток входа. Попробуйте через {secs} с."),
            ));
        }
    }
    match check_admin_token(&state.ctx, headers) {
        Ok(()) => {
            state.admin_fail_limits.lock().unwrap().clear(ip);
            Ok(())
        }
        Err(err) => {
            if !state.ctx.config.admin_token.is_empty() {
                state.admin_fail_limits.lock().unwrap().record_only(ip);
            }
            Err(err)
        }
    }
}

async fn admin_overview(
    State(state): State<Arc<WebState>>,
    ConnectInfo(addr): ConnectInfo<SocketAddr>,
    headers: HeaderMap,
) -> Result<Json<crate::store::AdminOverview>, AppError> {
    let ip = client_ip(&headers, Some(addr));
    check_admin_ip(&state, &headers, &ip)?;
    Ok(Json(state.ctx.store.admin_overview()))
}

async fn admin_recent(
    State(state): State<Arc<WebState>>,
    ConnectInfo(addr): ConnectInfo<SocketAddr>,
    headers: HeaderMap,
    Query(query): Query<AdminQuery>,
) -> Result<Json<Vec<Answer>>, AppError> {
    let ip = client_ip(&headers, Some(addr));
    check_admin_ip(&state, &headers, &ip)?;
    let limit = query.limit.unwrap_or(50).clamp(1, 500);
    Ok(Json(state.ctx.store.admin_list(
        query.status.as_deref(),
        query.q.as_deref(),
        limit,
    )))
}

async fn admin_answer(
    State(state): State<Arc<WebState>>,
    ConnectInfo(addr): ConnectInfo<SocketAddr>,
    headers: HeaderMap,
    Path(id): Path<u64>,
) -> Result<Json<Answer>, AppError> {
    let ip = client_ip(&headers, Some(addr));
    check_admin_ip(&state, &headers, &ip)?;
    state
        .ctx
        .store
        .find_by_id(id)
        .map(Json)
        .ok_or_else(|| AppError::new(404, "not_found", "Ответ не найден"))
}

async fn admin_update_answer(
    State(state): State<Arc<WebState>>,
    ConnectInfo(addr): ConnectInfo<SocketAddr>,
    headers: HeaderMap,
    Path(id): Path<u64>,
    Json(patch): Json<AdminPatch>,
) -> Result<Json<Answer>, AppError> {
    let ip = client_ip(&headers, Some(addr));
    check_admin_ip(&state, &headers, &ip)?;
    state
        .ctx
        .store
        .admin_update(id, patch)?
        .map(Json)
        .ok_or_else(|| AppError::new(404, "not_found", "Ответ не найден"))
}

async fn admin_delete_answer(
    State(state): State<Arc<WebState>>,
    ConnectInfo(addr): ConnectInfo<SocketAddr>,
    headers: HeaderMap,
    Path(id): Path<u64>,
) -> Result<Json<serde_json::Value>, AppError> {
    let ip = client_ip(&headers, Some(addr));
    check_admin_ip(&state, &headers, &ip)?;
    if state.ctx.store.delete(id)? {
        Ok(Json(json!({ "ok": true })))
    } else {
        Err(AppError::new(404, "not_found", "Ответ не найден"))
    }
}

async fn admin_backup(
    State(state): State<Arc<WebState>>,
    ConnectInfo(addr): ConnectInfo<SocketAddr>,
    headers: HeaderMap,
) -> Result<Response, AppError> {
    let ip = client_ip(&headers, Some(addr));
    check_admin_ip(&state, &headers, &ip)?;

    let nanos = SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map(|duration| duration.as_nanos())
        .unwrap_or(0);
    let tmp = std::env::temp_dir().join(format!("cdz-backup-{nanos}.db"));
    let _ = std::fs::remove_file(&tmp);

    state.ctx.store.backup_to(&tmp)?;
    let bytes = std::fs::read(&tmp)?;
    let _ = std::fs::remove_file(&tmp);

    Ok((
        [
            (header::CONTENT_TYPE, "application/vnd.sqlite3"),
            (
                header::CONTENT_DISPOSITION,
                "attachment; filename=\"answers.db\"",
            ),
        ],
        bytes,
    )
        .into_response())
}

fn split_clean(raw: &str, sep: char) -> Vec<String> {
    raw.split(sep)
        .map(str::trim)
        .filter(|part| !part.is_empty())
        .map(str::to_string)
        .collect()
}

fn render_sheet_answer_block(item: &SheetItem) -> String {
    let ans = item.answer.trim();

    // 1. Формат «Соответствие»: «признак — группа; признак — группа»
    let semi_parts = split_clean(ans, ';');
    let sep_re_parts: Vec<(&str, &str)> = semi_parts
        .iter()
        .filter_map(|part| {
            part.split_once(" — ")
                .or_else(|| part.split_once(" – "))
                .or_else(|| part.split_once(" -> "))
        })
        .collect();
    if semi_parts.len() >= 2 && sep_re_parts.len() == semi_parts.len() {
        let mut out = String::from("<div class=\"sheet-pairs\">");
        for (left, right) in sep_re_parts {
            out.push_str(&format!(
                "<div class=\"sheet-pair\"><span class=\"pair-l\">{}</span><span class=\"pair-arrow\">→</span><span class=\"pair-r\">{}</span></div>",
                escape_html(left.trim()),
                escape_html(right.trim())
            ));
        }
        out.push_str("</div>");
        return out;
    }

    // 1б. Формат пропусков и полей ввода: «Пропуск 1: >; Поле 1: -5/3; Пропуск 2: <; Поле 2: 5/16»
    let blank_rows: Vec<(&str, &str)> = semi_parts
        .iter()
        .filter_map(|part| {
            let (k, v) = part.split_once(':')?;
            let kl = k.trim().to_lowercase();
            if kl.starts_with("пропуск ") || kl.starts_with("поле ") {
                Some((k.trim(), v.trim()))
            } else {
                None
            }
        })
        .collect();
    if !blank_rows.is_empty() && blank_rows.len() == semi_parts.len() {
        let mut out = String::from("<div class=\"sheet-pairs\">");
        for (label, val) in blank_rows {
            out.push_str(&format!(
                "<div class=\"sheet-pair\"><span class=\"pair-l\">{}</span><span class=\"pair-arrow\">→</span><span class=\"pair-r\">{}</span></div>",
                escape_html(label),
                escape_html(val)
            ));
        }
        out.push_str("</div>");
        return out;
    }

    // 2. Варианты ответа из списка + отмеченные
    let mut html = String::new();
    if !item.options.is_empty() {
        html.push_str("<ul class=\"sheet-opts\">");
        for (idx, opt) in item.options.iter().enumerate() {
            let hit = item.answer_indexes.contains(&idx);
            let cls = if hit { "sheet-opt is-hit" } else { "sheet-opt" };
            let mark = if hit { "✅" } else { "·" };
            html.push_str(&format!(
                "<li class=\"{cls}\"><span>{mark}</span><span>{}</span></li>",
                escape_html(opt)
            ));
        }
        html.push_str("</ul>");
    }

    html.push_str(&format!(
        "<div class=\"answer-box\"><div class=\"answer-label\">Правильный ответ</div><div class=\"answer-value\">{}</div></div>",
        escape_html(ans)
    ));
    html
}

fn render_sheet_not_found(site: &str) -> Response {
    let html = format!(
        r##"<!doctype html>
<html lang="ru">
  <head>
    <meta charset="utf-8" />
    <meta name="viewport" content="width=device-width, initial-scale=1" />
    <meta name="robots" content="noindex, nofollow, noarchive" />
    <title>Страница не найдена | РешуЦДЗ</title>
    <link rel="icon" href="/icon.svg" type="image/svg+xml" />
    <link rel="stylesheet" href="/styles.css?v=3" />
  </head>
  <body>
    <main class="container main" style="max-width:620px;padding-top:48px">
      <article class="card workspace">
        <h1 style="font-size:22px;margin-bottom:8px">Страница ответов не найдена</h1>
        <p class="subtitle" style="margin-bottom:16px">Ссылка устарела (страницы хранятся 7 дней) или была удалена владельцем.</p>
        <a class="btn-verify" href="{}">На главную РешуЦДЗ</a>
      </article>
    </main>
  </body>
</html>"##,
        escape_html(site)
    );
    (
        StatusCode::NOT_FOUND,
        [
            (header::CONTENT_TYPE, "text/html; charset=utf-8"),
            (header::CACHE_CONTROL, "no-store"),
            (
                header::HeaderName::from_static("x-robots-tag"),
                "noindex, nofollow, noarchive",
            ),
        ],
        html,
    )
        .into_response()
}

fn render_sheet_html(sheet: &SharedSheet, site: &str) -> String {
    let base = site.trim_end_matches('/');
    let sheet_url = format!("{base}/s/{}", sheet.code);
    let txt_url = format!("{base}/s/{}/txt", sheet.code);

    let mut jump_pills = String::new();
    let mut cards = String::new();
    let mut all_copy = String::new();

    for (idx, item) in sheet.items.iter().enumerate() {
        let num_str = item
            .task_num
            .map(|n| format!("№{n}"))
            .unwrap_or_else(|| format!("#{}", idx + 1));
        let anchor = format!("task-{}", idx + 1);
        jump_pills.push_str(&format!(
            "<a class=\"jump-pill\" href=\"#{anchor}\">{num_str}</a>"
        ));

        let subj_badge = if item.subject.trim().is_empty() {
            String::new()
        } else {
            format!("<span class=\"badge\">{}</span>", escape_html(&item.subject))
        };
        let src_badge = if item.cached {
            "<span class=\"badge badge-ok\">✓ Из базы</span>"
        } else {
            "<span class=\"badge badge-ai\">ИИ</span>"
        };

        let answer_block = render_sheet_answer_block(item);
        let expl_html = if item.explanation.trim().is_empty() {
            String::new()
        } else {
            format!(
                "<p class=\"explanation\">{}</p>",
                escape_html(item.explanation.trim())
            )
        };

        let copy_payload = if item.explanation.trim().is_empty() {
            format!("Задание {num_str}\nОтвет: {}", item.answer.trim())
        } else {
            format!(
                "Задание {num_str}\nОтвет: {}\nОбъяснение: {}",
                item.answer.trim(),
                item.explanation.trim()
            )
        };

        let display_q = service::clean_question_for_display(&item.question);
        let safe_photo = crate::store::sanitize_task_image(&item.task_image);
        let photo_html = if safe_photo.is_empty() {
            String::new()
        } else {
            let escaped_src = escape_html(&safe_photo);
            format!(
                "<figure class=\"sheet-photo\"><button class=\"sheet-photo-btn\" type=\"button\" data-zoom-src=\"{escaped_src}\" title=\"Увеличить фото задания\"><img src=\"{escaped_src}\" loading=\"lazy\" alt=\"Фото задания {num_str}\" /></button></figure>"
            )
        };

        all_copy.push_str(&format!(
            "Задание {num_str}: {}\nОтвет: {}\n\n",
            display_q,
            item.answer.trim()
        ));

        cards.push_str(&format!(
            "<article class=\"card sheet-card\" id=\"{anchor}\">\
               <div class=\"sheet-head\">\
                 <div class=\"result-meta\">\
                   <span class=\"badge badge-num\">Задание {num_str}</span>\
                   {subj_badge}\
                   {src_badge}\
                 </div>\
                 <button class=\"btn-ghost btn-sm copy-item\" type=\"button\" data-copy=\"{}\">Скопировать</button>\
               </div>\
               {photo_html}\
               <h2 class=\"sheet-q\">{}</h2>\
               {answer_block}\
               {expl_html}\
             </article>",
            escape_html(&copy_payload),
            escape_html(&display_q)
        ));
    }

    let source_badge = if sheet.source_label.trim().is_empty() {
        String::new()
    } else {
        format!(
            "<span class=\"badge\">{}</span>",
            escape_html(&sheet.source_label)
        )
    };

    format!(
        r##"<!doctype html>
<html lang="ru">
  <head>
    <meta charset="utf-8" />
    <meta name="viewport" content="width=device-width, initial-scale=1, viewport-fit=cover" />
    <meta name="robots" content="noindex, nofollow, noarchive" />
    <meta name="theme-color" content="#F6F8FB" />
    <title>{title} — ответы | РешуЦДЗ</title>
    <link rel="icon" href="/icon.svg" type="image/svg+xml" />

<link rel="stylesheet" href="/vendor/katex/katex.min.css" />
    <link rel="stylesheet" href="/styles.css?v=3" />
    <style>
      .sheet-summary {{ margin-bottom: 16px; }}
      .sheet-actions {{ display: flex; flex-wrap: wrap; gap: 8px; margin-top: 14px; }}
      .jump-bar {{ display: flex; flex-wrap: wrap; gap: 6px; margin-bottom: 18px; }}
      .jump-pill {{ display: inline-flex; align-items: center; justify-content: center; padding: 6px 12px; border-radius: 999px; background: var(--surface, #fff); border: 1px solid var(--border, rgba(148,163,184,0.28)); color: var(--text); text-decoration: none; font-size: 13px; font-weight: 700; }}
      .jump-pill:hover {{ border-color: #2563EB; color: #2563EB; }}
      .sheet-list {{ display: grid; gap: 16px; }}
      .sheet-card {{ padding: 20px; }}
      .sheet-head {{ display: flex; align-items: center; justify-content: space-between; gap: 10px; margin-bottom: 10px; flex-wrap: wrap; }}
      .sheet-q {{ font-size: 17px; line-height: 1.48; margin: 0 0 12px; white-space: pre-wrap; }}
      .badge-num {{ background: rgba(37, 99, 235, 0.12); color: #2563EB; }}
      .badge-ok {{ background: rgba(22, 163, 74, 0.14); color: #15803D; }}
      .badge-ai {{ background: rgba(100, 116, 139, 0.14); color: var(--muted); }}
      .sheet-opts {{ list-style: none; padding: 0; margin: 0 0 12px; display: grid; gap: 6px; }}
      .sheet-opt {{ display: flex; gap: 8px; padding: 8px 11px; border-radius: 10px; border: 1px solid rgba(148,163,184,0.22); font-size: 14px; line-height: 1.4; }}
      .sheet-opt.is-hit {{ border-color: rgba(22,163,74,0.5); background: rgba(22,163,74,0.08); font-weight: 600; }}
      .sheet-pairs {{ display: grid; gap: 8px; margin-bottom: 10px; }}
      .sheet-pair {{ display: flex; align-items: center; flex-wrap: wrap; gap: 8px; padding: 9px 12px; border-radius: 10px; border: 1px solid rgba(37,99,235,0.24); background: rgba(37,99,235,0.05); font-size: 14px; }}
      .pair-l {{ font-weight: 500; }}
      .pair-arrow {{ color: #2563EB; font-weight: 700; }}
      .pair-r {{ font-weight: 700; color: #1D4ED8; }}
      .sheet-photo {{ margin: 0 0 12px; }}
      .sheet-photo-btn {{ display: block; width: 100%; padding: 6px; border: 1px solid var(--border, rgba(148,163,184,0.28)); border-radius: 12px; background: #FFFFFF; cursor: zoom-in; text-align: center; transition: border-color 150ms ease; }}
      .sheet-photo-btn:hover {{ border-color: #2563EB; }}
      .sheet-photo img {{ display: block; width: 100%; max-height: 360px; object-fit: contain; border-radius: 8px; background: #FFFFFF; }}
      .sheet-lightbox {{ position: fixed; inset: 0; background: rgba(15, 23, 42, 0.88); display: flex; align-items: center; justify-content: center; padding: 20px; z-index: 9999; }}
      .sheet-lightbox[hidden] {{ display: none !important; }}
      .sheet-lightbox img {{ max-width: min(94vw, 1140px); max-height: 90vh; border-radius: 12px; background: #FFFFFF; box-shadow: 0 20px 50px rgba(0, 0, 0, 0.45); }}
      .sheet-lightbox-close {{ position: fixed; top: 16px; right: 20px; width: 40px; height: 40px; border-radius: 999px; border: 0; background: #FFFFFF; color: #0F172A; font-size: 20px; font-weight: 700; cursor: pointer; }}
      [data-theme="dark"] .pair-r {{ color: #93C5FD; }}
      [data-theme="dark"] .badge-ok {{ color: #86EFAC; }}
    </style>
    <script src="/sheet.js?v=1" defer></script>
  </head>
  <body>
    <header class="topbar">
      <div class="container topbar-inner">
        <a class="brand" href="/" translate="no">
          <span class="brand-mark" aria-hidden="true">✓</span>
          <span class="brand-name">РешуЦДЗ</span>
        </a>
        <div class="topbar-meta">
          <a class="btn-ghost btn-sm" href="{txt_url}" download>Скачать TXT</a>
          <a class="btn-ghost btn-sm" href="/extension">Расширение</a>
        </div>
      </div>
    </header>

    <main id="main" class="container main">
      <section class="card workspace sheet-summary">
        <div class="result-meta" style="margin-bottom:8px">
          {source_badge}
          <span class="badge">Заданий: {count}</span>
          <span class="badge">Хранится 7 дней · Доступ только по ссылке</span>
        </div>
        <h1 style="font-size:22px;margin:0 0 6px">{title}</h1>
        <p class="subtitle" style="margin:0">Сводка всех разобранных ответов. Всегда проверяйте решение перед отправкой теста.</p>
        <div class="sheet-actions">
          <button class="btn-verify" type="button" id="copy-link" data-copy="{sheet_url}">Скопировать ссылку</button>
          <button class="btn-ghost" type="button" id="copy-all" data-copy="{all_copy_attr}">Скопировать все ответы</button>
          <a class="btn-ghost" href="{txt_url}" download>Скачать TXT</a>
        </div>
      </section>

      <nav class="jump-bar" aria-label="Быстрый переход к заданию">
        {jump_pills}
      </nav>

      <section class="sheet-list">
        {cards}
      </section>
    </main>

    <div class="sheet-lightbox" id="sheet-lightbox" hidden>
      <button class="sheet-lightbox-close" id="sheet-lightbox-close" type="button" aria-label="Закрыть фото">✕</button>
      <img id="sheet-lightbox-img" alt="Увеличенное фото задания" />
    </div>

    <script defer src="/vendor/katex/katex.min.js"></script>
    <script defer src="/vendor/katex/auto-render.min.js"></script>

  </body>
</html>"##,
        title = escape_html(&sheet.title),
        source_badge = source_badge,
        count = sheet.items.len(),
        sheet_url = escape_html(&sheet_url),
        txt_url = escape_html(&txt_url),
        all_copy_attr = escape_html(all_copy.trim()),
        jump_pills = jump_pills,
        cards = cards,
    )
}

async fn sheet_create(
    State(state): State<Arc<WebState>>,
    ConnectInfo(addr): ConnectInfo<SocketAddr>,
    headers: HeaderMap,
    body: Bytes,
) -> Result<Json<serde_json::Value>, AppError> {
    let ip = client_ip(&headers, Some(addr));
    check_window_limit(
        &state.sheet_limits,
        &ip,
        "Слишком много сохранений страниц за час.",
    )?;
    if body.len() > 6 * 1024 * 1024 {
        return Err(AppError::new(
            413,
            "payload_too_large",
            "Слишком большой размер листа ответов.",
        ));
    }

    let request: SheetRequest = serde_json::from_slice(&body)
        .map_err(|_| AppError::new(400, "bad_json", "Некорректный JSON в запросе"))?;

    let write_key = headers
        .get("x-cdz-write-key")
        .and_then(|v| v.to_str().ok())
        .map(str::trim)
        .filter(|s| !s.is_empty());

    let (sheet, created_write_key) = state.ctx.store.create_or_update_sheet(
        request.code.as_deref(),
        write_key,
        &request.title,
        &request.source_label,
        request.items,
        7 * 24 * 3600,
    )?;

    if let Some(raw_sess) = headers
        .get("x-cdz-session")
        .and_then(|v| v.to_str().ok())
        .map(str::trim)
        .filter(|s| (16..=128).contains(&s.len()))
    {
        let sess_hash = sha256_hex(raw_sess);
        if state.ctx.store.find_tg_session_by_hash(&sess_hash).is_some() {
            state
                .ctx
                .store
                .touch_tg_session(&sess_hash, Some(&sheet.code));
        }
    }

    let site = state.ctx.config.public_url.trim_end_matches('/');
    let url = format!("{site}/s/{}", sheet.code);
    let txt_url = format!("{site}/s/{}/txt", sheet.code);

    Ok(Json(json!({
        "ok": true,
        "code": sheet.code,
        "write_key": created_write_key,
        "url": url,
        "txt_url": txt_url,
        "expires_at": sheet.expires_at,
        "count": sheet.items.len(),
    })))
}

async fn sheet_delete(
    State(state): State<Arc<WebState>>,
    Path(code): Path<String>,
    headers: HeaderMap,
) -> Result<Json<serde_json::Value>, AppError> {
    let write_key = headers
        .get("x-cdz-write-key")
        .and_then(|v| v.to_str().ok())
        .map(str::trim)
        .unwrap_or("");
    if write_key.is_empty() {
        return Err(AppError::new(
            403,
            "forbidden",
            "Требуется ключ владельца для удаления страницы.",
        ));
    }
    let deleted = state.ctx.store.delete_sheet(&code, write_key)?;
    Ok(Json(json!({ "ok": deleted })))
}

async fn sheet_page(State(state): State<Arc<WebState>>, Path(code): Path<String>) -> Response {
    let site = state.ctx.config.public_url.trim_end_matches('/');
    let Some(sheet) = state.ctx.store.find_sheet(&code) else {
        return render_sheet_not_found(site);
    };
    let html = render_sheet_html(&sheet, site);
    (
        [
            (header::CONTENT_TYPE, "text/html; charset=utf-8"),
            (header::CACHE_CONTROL, "no-store"),
            (header::REFERRER_POLICY, "no-referrer"),
            (
                header::HeaderName::from_static("x-robots-tag"),
                "noindex, nofollow, noarchive",
            ),
        ],
        html,
    )
        .into_response()
}

async fn sheet_txt(
    State(state): State<Arc<WebState>>,
    Path(code): Path<String>,
) -> Result<Response, AppError> {
    let sheet = state
        .ctx
        .store
        .find_sheet(&code)
        .ok_or_else(|| AppError::new(404, "not_found", "Страница ответов не найдена"))?;
    let body = service::sheet_txt(&sheet, &state.ctx.config.public_url);
    let safe_code: String = sheet
        .code
        .chars()
        .filter(|c| c.is_ascii_alphanumeric() || *c == '-' || *c == '_')
        .take(32)
        .collect();
    let filename = format!("cdz-otveti-{safe_code}.txt");
    let mut headers = HeaderMap::new();
    headers.insert(
        header::CONTENT_TYPE,
        HeaderValue::from_static("text/plain; charset=utf-8"),
    );
    headers.insert(header::CACHE_CONTROL, HeaderValue::from_static("no-store"));
    headers.insert(
        header::HeaderName::from_static("x-robots-tag"),
        HeaderValue::from_static("noindex, nofollow, noarchive"),
    );
    let disposition = HeaderValue::from_str(&format!("attachment; filename=\"{filename}\""))
        .map_err(|_| AppError::internal("bad header"))?;
    headers.insert(header::CONTENT_DISPOSITION, disposition);
    Ok((headers, body).into_response())
}

fn require_ext_session(
    state: &WebState,
    headers: &HeaderMap,
) -> Result<crate::store::TgSession, AppError> {
    let raw = headers
        .get("x-cdz-session")
        .and_then(|v| v.to_str().ok())
        .map(str::trim)
        .unwrap_or("");
    if !(16..=128).contains(&raw.len()) {
        return Err(AppError::new(
            401,
            "unauthorized",
            "Сессия Telegram отсутствует или истекла",
        ));
    }
    let sess_hash = sha256_hex(raw);
    state
        .ctx
        .store
        .find_tg_session_by_hash(&sess_hash)
        .ok_or_else(|| AppError::new(401, "unauthorized", "Сессия Telegram отключена или недействительна"))
}

async fn ext_pair_start(
    State(state): State<Arc<WebState>>,
    ConnectInfo(addr): ConnectInfo<SocketAddr>,
    headers: HeaderMap,
) -> Result<Json<serde_json::Value>, AppError> {
    let ip = client_ip(&headers, Some(addr));
    check_window_limit(
        &state.pair_limits,
        &ip,
        "Слишком много попыток привязки Telegram.",
    )?;

    let bot_user = state
        .ctx
        .config
        .bot_username
        .trim()
        .trim_start_matches('@');
    if state.ctx.config.bot_token.trim().is_empty() || bot_user.is_empty() {
        return Err(AppError::new(
            503,
            "bot_disabled",
            "Telegram-бот сейчас отключён на сервере.",
        ));
    }

    let pair_code = state.ctx.store.generate_token(12)?;
    let claim_token = state.ctx.store.generate_token(24)?;
    let claim_hash = sha256_hex(&claim_token);
    state
        .ctx
        .ext_bridge
        .create_pending_pair(&pair_code, &claim_hash, 600);

    let deep_link = format!("https://t.me/{bot_user}?start=ext_{pair_code}");
    Ok(Json(json!({
        "ok": true,
        "pair_code": pair_code,
        "claim_token": claim_token,
        "deep_link": deep_link,
        "expires_in": 600,
    })))
}

async fn ext_pair_claim(
    State(state): State<Arc<WebState>>,
    ConnectInfo(addr): ConnectInfo<SocketAddr>,
    headers: HeaderMap,
    Json(request): Json<PairClaimRequest>,
) -> Result<Json<serde_json::Value>, AppError> {
    let ip = client_ip(&headers, Some(addr));
    check_window_limit(
        &state.ext_poll_limits,
        &ip,
        "Слишком частые запросы подтверждения.",
    )?;

    let pair_code = request.pair_code.trim();
    let claim_token = request.claim_token.trim();
    if pair_code.is_empty() || claim_token.is_empty() {
        return Err(AppError::new(
            400,
            "bad_request",
            "Укажите код и ключ привязки.",
        ));
    }

    let claim_hash = sha256_hex(claim_token);
    match state
        .ctx
        .ext_bridge
        .claim_pending_pair(pair_code, &claim_hash)
    {
        Ok(None) => Ok(Json(json!({ "ok": true, "paired": false }))),
        Ok(Some((chat_id, tg_username))) => {
            let session_secret = state.ctx.store.generate_token(32)?;
            let sess_hash = sha256_hex(&session_secret);
            state
                .ctx
                .store
                .save_tg_session(&sess_hash, chat_id, &tg_username)?;
            Ok(Json(json!({
                "ok": true,
                "paired": true,
                "session_secret": session_secret,
                "tg_username": tg_username,
            })))
        }
        Err(msg) if msg.contains("ключ") => Err(AppError::new(403, "forbidden", msg)),
        Err(msg) => Err(AppError::new(410, "pair_expired", msg)),
    }
}

async fn ext_poll(
    State(state): State<Arc<WebState>>,
    ConnectInfo(addr): ConnectInfo<SocketAddr>,
    headers: HeaderMap,
    Json(request): Json<ExtPollRequest>,
) -> Result<Json<serde_json::Value>, AppError> {
    let ip = client_ip(&headers, Some(addr));
    check_window_limit(
        &state.ext_poll_limits,
        &ip,
        "Слишком частые запросы опроса.",
    )?;
    let sess = require_ext_session(&state, &headers)?;

    let sheet_code = if is_valid_token_id(request.sheet_code.trim()) {
        request.sheet_code.trim().to_string()
    } else {
        String::new()
    };

    state.ctx.ext_bridge.update_status(
        &sess.session_hash,
        ExtTabStatus {
            page_title: request.page_title,
            mode: request.mode,
            active_task: request.active_task,
            total_tasks: request.total_tasks.min(200),
            solved_count: request.solved_count.min(200),
            busy: request.busy,
            sheet_code: sheet_code.clone(),
            updated_at: 0,
        },
    );
    state.ctx.store.touch_tg_session(
        &sess.session_hash,
        if sheet_code.is_empty() {
            None
        } else {
            Some(sheet_code.as_str())
        },
    );
    let commands = state.ctx.ext_bridge.drain(&sess.session_hash);

    Ok(Json(json!({
        "ok": true,
        "paired": true,
        "tg_username": sess.tg_username,
        "commands": commands,
    })))
}

async fn ext_push(
    State(state): State<Arc<WebState>>,
    ConnectInfo(addr): ConnectInfo<SocketAddr>,
    headers: HeaderMap,
    Json(request): Json<ExtPushRequest>,
) -> Result<Json<serde_json::Value>, AppError> {
    let ip = client_ip(&headers, Some(addr));
    check_window_limit(
        &state.ext_push_limits,
        &ip,
        "Слишком много уведомлений в Telegram.",
    )?;
    let sess = require_ext_session(&state, &headers)?;

    let site = state.ctx.config.public_url.trim_end_matches('/');
    let sheet_code = request.sheet_code.trim();
    let sheet_url = if is_valid_token_id(sheet_code) {
        Some(format!("{site}/s/{sheet_code}"))
    } else {
        None
    };

    if sheet_url.is_some() {
        state
            .ctx
            .store
            .touch_tg_session(&sess.session_hash, Some(sheet_code));
    }

    let html = match request.kind.as_str() {
        "summary" => {
            let Some(sheet) = state.ctx.store.find_sheet(sheet_code) else {
                return Err(AppError::new(
                    404,
                    "not_found",
                    "Страница ответов пока не создана",
                ));
            };
            telegram::format_sheet_tg_summary(&sheet, site)
        }
        "notice" => {
            let q = request.question.trim();
            let has_emoji = q.starts_with('⏳')
                || q.starts_with('⚠')
                || q.starts_with('✅')
                || q.starts_with('🎉')
                || q.starts_with('📌')
                || q.starts_with('🚀');
            let mut msg = if has_emoji {
                format!("<b>{}</b>", escape_html(q))
            } else {
                format!("🎉 <b>{}</b>", escape_html(q))
            };
            if !request.answer.trim().is_empty() {
                msg.push_str(&format!("\n{}", escape_html(request.answer.trim())));
            }
            if let Some(ref url) = sheet_url {
                msg.push_str(&format!(
                    "\n\n<a href=\"{}\">🌐 Открыть все ответы на сайте</a>",
                    escape_html(url)
                ));
            }
            msg
        }
        _ => telegram::format_ext_answer_push(
            request.task_num,
            &request.subject,
            &request.question,
            &request.answer,
            &request.explanation,
            sheet_url.as_deref(),
        ),
    };

    let markup = telegram::ext_control_keyboard(
        sheet_url.as_deref(),
        request.total_tasks.min(99),
        request.busy,
    );
    let sent = telegram::push_html(&state.ctx, sess.chat_id, &html, Some(markup)).await;
    Ok(Json(json!({ "ok": sent })))
}

async fn ext_unlink(
    State(state): State<Arc<WebState>>,
    headers: HeaderMap,
) -> Result<Json<serde_json::Value>, AppError> {
    let sess = require_ext_session(&state, &headers)?;
    state.ctx.ext_bridge.clear_session(&sess.session_hash);
    state
        .ctx
        .store
        .delete_tg_session_by_hash(&sess.session_hash)?;
    Ok(Json(json!({ "ok": true })))
}

fn check_vault_key(state: &WebState, headers: &HeaderMap, ip: &str) -> Result<(), AppError> {
    if state.ctx.config.db_export_key.trim().len() < 64 {
        return Err(AppError::new(
            403,
            "forbidden",
            "Ключ выгрузки базы не настроен",
        ));
    }
    {
        let mut guard = state.vault_fail_limits.lock().unwrap();
        if let Err(secs) = guard.peek_ok(ip) {
            return Err(AppError::new(
                429,
                "rate_limited",
                format!("Слишком много неверных попыток доступа. Повторите через {secs} с."),
            ));
        }
    }

    let x_key = headers
        .get("x-db-key")
        .and_then(|v| v.to_str().ok())
        .map(str::trim);
    let bearer = headers
        .get(header::AUTHORIZATION)
        .and_then(|v| v.to_str().ok())
        .and_then(|v| v.strip_prefix("Bearer "))
        .map(str::trim);
    let candidate = x_key.or(bearer).unwrap_or("");

    if !candidate.is_empty()
        && constant_time_eq(
            state.ctx.config.db_export_key.as_bytes(),
            candidate.as_bytes(),
        )
    {
        state.vault_fail_limits.lock().unwrap().clear(ip);
        Ok(())
    } else {
        state.vault_fail_limits.lock().unwrap().record_only(ip);
        Err(AppError::new(403, "forbidden", "Неверный ключ выгрузки базы"))
    }
}

async fn vault_db(
    State(state): State<Arc<WebState>>,
    ConnectInfo(addr): ConnectInfo<SocketAddr>,
    headers: HeaderMap,
) -> Result<Response, AppError> {
    let ip = client_ip(&headers, Some(addr));
    check_vault_key(&state, &headers, &ip)?;

    let nanos = SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map(|duration| duration.as_nanos())
        .unwrap_or(0);
    let tmp = std::env::temp_dir().join(format!("cdz-vault-{nanos}.db"));
    let _ = std::fs::remove_file(&tmp);

    if let Err(err) = state.ctx.store.backup_to(&tmp) {
        let _ = std::fs::remove_file(&tmp);
        return Err(err);
    }
    let bytes = std::fs::read(&tmp)?;
    let _ = std::fs::remove_file(&tmp);

    Ok((
        [
            (header::CONTENT_TYPE, "application/vnd.sqlite3"),
            (header::CACHE_CONTROL, "no-store"),
            (
                header::CONTENT_DISPOSITION,
                "attachment; filename=\"answers.db\"",
            ),
        ],
        bytes,
    )
        .into_response())
}

async fn vault_json(
    State(state): State<Arc<WebState>>,
    ConnectInfo(addr): ConnectInfo<SocketAddr>,
    headers: HeaderMap,
) -> Result<Response, AppError> {
    let ip = client_ip(&headers, Some(addr));
    check_vault_key(&state, &headers, &ip)?;

    let items = state.ctx.store.export_all_answers();
    let exported_at = SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map(|d| d.as_secs())
        .unwrap_or(0);
    let body = serde_json::to_vec_pretty(&json!({
        "ok": true,
        "count": items.len(),
        "exported_at": exported_at,
        "items": items,
    }))
    .map_err(|err| AppError::internal(format!("JSON export: {err}")))?;

    Ok((
        [
            (header::CONTENT_TYPE, "application/json; charset=utf-8"),
            (header::CACHE_CONTROL, "no-store"),
            (
                header::CONTENT_DISPOSITION,
                "attachment; filename=\"cdz-database.json\"",
            ),
        ],
        body,
    )
        .into_response())
}

pub fn allowed_cors_origin(origin: &str, public_url: &str) -> bool {
    let Ok(url) = reqwest::Url::parse(origin.trim()) else { return false; };
    if !url.username().is_empty() || url.password().is_some() || url.query().is_some() || url.fragment().is_some() || !matches!(url.path(), "" | "/") { return false; }
    let host = url.host_str().unwrap_or("");
    match url.scheme() {
        "chrome-extension" => url.port().is_none() && host.len() == 32 && host.bytes().all(|c| (b'a'..=b'p').contains(&c)),
        "moz-extension" => url.port().is_none() && host.len() == 36 && host.bytes().enumerate().all(|(i, c)| if [8, 13, 18, 23].contains(&i) { c == b'-' } else { c.is_ascii_hexdigit() }),
        "https" | "http" => reqwest::Url::parse(public_url).map(|site| url.origin() == site.origin()).unwrap_or(false),
        _ => false,
    }
}

fn validate_api_write(method: &Method, path: &str, headers: &HeaderMap, public_url: &str) -> Result<(), AppError> {
    if !path.starts_with("/api/") || !matches!(*method, Method::POST | Method::PUT | Method::PATCH | Method::DELETE) { return Ok(()); }
    if let Some(origin) = headers.get(header::ORIGIN) {
        let origin = origin.to_str().map_err(|_| AppError::new(400, "bad_origin", "Некорректный источник запроса"))?;
        if !allowed_cors_origin(origin, public_url) { return Err(AppError::new(403, "forbidden_origin", "Запрос с этого сайта запрещён")); }
    }
    if matches!(*method, Method::POST | Method::PUT | Method::PATCH) {
        let json = headers.get(header::CONTENT_TYPE).and_then(|v| v.to_str().ok()).and_then(|v| v.split(';').next()).map(str::trim).map(|v| v.eq_ignore_ascii_case("application/json")).unwrap_or(false);
        if !json { return Err(AppError::new(415, "unsupported_media_type", "Используйте Content-Type: application/json")); }
    }
    Ok(())
}

fn apply_cors_headers(headers: &mut HeaderMap, origin: &str) {
    if let Ok(val) = HeaderValue::from_str(origin) {
        headers.insert(header::ACCESS_CONTROL_ALLOW_ORIGIN, val);
    }
    headers.insert(
        header::ACCESS_CONTROL_ALLOW_METHODS,
        HeaderValue::from_static("GET, POST, DELETE, OPTIONS"),
    );
    headers.insert(
        header::ACCESS_CONTROL_ALLOW_HEADERS,
        HeaderValue::from_static("Content-Type, X-CDZ-Session, X-CDZ-Write-Key"),
    );
    headers.insert(header::VARY, HeaderValue::from_static("Origin"));
}

async fn extension_cors(
    State(state): State<Arc<WebState>>,
    req: Request,
    next: Next,
) -> Response {
    let path = req.uri().path().to_string();
    let is_public_api = path.starts_with("/api/")
        && !path.starts_with("/api/admin/")
        && !path.starts_with("/api/vault/");
    let origin = req
        .headers()
        .get(header::ORIGIN)
        .and_then(|value| value.to_str().ok())
        .map(str::to_string);

    let allowed = is_public_api
        && origin
            .as_deref()
            .map(|o| allowed_cors_origin(o, &state.ctx.config.public_url))
            .unwrap_or(false);

    if allowed && req.method() == Method::OPTIONS {
        let mut resp = StatusCode::NO_CONTENT.into_response();
        apply_cors_headers(resp.headers_mut(), origin.as_deref().unwrap_or(""));
        return resp;
    }

    if let Err(error) = validate_api_write(req.method(), &path, req.headers(), &state.ctx.config.public_url) {
        return error.into_response();
    }
    let mut resp = next.run(req).await;
    if allowed {
        apply_cors_headers(resp.headers_mut(), origin.as_deref().unwrap_or(""));
    }
    resp
}

async fn global_rate_limit(
    State(state): State<Arc<WebState>>,
    req: Request,
    next: Next,
) -> Response {
    if req.uri().path() == "/healthz" {
        return next.run(req).await;
    }
    let addr = req
        .extensions()
        .get::<ConnectInfo<SocketAddr>>()
        .map(|ci| ci.0);
    let ip = client_ip(req.headers(), addr);
    if check_window_limit(
        &state.global_limits,
        &ip,
        "Слишком много запросов с вашего IP.",
    )
    .is_err()
    {
        return AppError::new(
            429,
            "rate_limited",
            "Слишком много запросов. Подождите минуту.",
        )
        .into_response();
    }
    next.run(req).await
}

async fn security_headers(req: Request, next: Next) -> Response {
    let private_response = req.uri().path().starts_with("/api/") || req.uri().path().starts_with("/s/");
    let static_document = matches!(req.uri().path(), "/" | "/index.html" | "/extension" | "/privacy" | "/terms");
    let mut resp = next.run(req).await;
    let headers = resp.headers_mut();
    if private_response { headers.insert(header::CACHE_CONTROL, HeaderValue::from_static("no-store")); }
    headers.entry(header::X_CONTENT_TYPE_OPTIONS).or_insert_with(|| {
        HeaderValue::from_static("nosniff")
    });
    headers
        .entry(header::X_FRAME_OPTIONS)
        .or_insert_with(|| HeaderValue::from_static("DENY"));
    headers
        .entry(header::REFERRER_POLICY)
        .or_insert_with(|| HeaderValue::from_static("no-referrer"));
    headers
        .entry(header::HeaderName::from_static("permissions-policy"))
        .or_insert_with(|| HeaderValue::from_static("camera=(), microphone=(), geolocation=()"));
    headers
        .entry(header::HeaderName::from_static("cross-origin-opener-policy"))
        .or_insert_with(|| HeaderValue::from_static("same-origin"));
    let is_html = headers
        .get(header::CONTENT_TYPE)
        .and_then(|v| v.to_str().ok())
        .map(|ct| ct.starts_with("text/html"))
        .unwrap_or(false);
    if is_html {
        headers
            .entry(header::CONTENT_SECURITY_POLICY)
            .or_insert_with(|| {
                HeaderValue::from_static(if static_document {
                    "default-src 'none'; script-src 'none'; style-src 'self'; font-src 'self'; img-src 'self'; connect-src 'none'; frame-ancestors 'none'; base-uri 'none'; form-action 'none'; object-src 'none'"
                } else {
                    "default-src 'none'; script-src 'self'; style-src 'self' 'unsafe-inline'; font-src 'self'; img-src 'self' data: blob:; connect-src 'self'; frame-ancestors 'none'; base-uri 'none'; form-action 'self'; object-src 'none'"
                })
            });
    }
    resp
}

pub fn build(ctx: Ctx) -> Router {
    let admin_path = ctx.config.admin_path.clone();
    let state = Arc::new(WebState {
        limits: std::sync::Mutex::new(Limits::new(ctx.config.daily_per_ip)),
        correction_limits: std::sync::Mutex::new(Limits::new(60)),
        feedback_limits: std::sync::Mutex::new(WindowLimits::new(120, 3600)),
        sheet_limits: std::sync::Mutex::new(WindowLimits::new(60, 3600)),
        pair_limits: std::sync::Mutex::new(WindowLimits::new(15, 900)),
        ext_poll_limits: std::sync::Mutex::new(WindowLimits::new(90, 60)),
        ext_push_limits: std::sync::Mutex::new(WindowLimits::new(60, 600)),
        admin_fail_limits: std::sync::Mutex::new(WindowLimits::new(5, 900)),
        solve_burst_limits: std::sync::Mutex::new(WindowLimits::new(15, 60)),
        vault_fail_limits: std::sync::Mutex::new(WindowLimits::new(3, 3600)),
        global_limits: std::sync::Mutex::new(WindowLimits::new(120, 60)),
        ctx,
    });

    Router::new()
        .route("/", get(index))
        .route("/index.html", get(index))
        .route("/privacy", get(privacy_page))
        .route("/terms", get(terms_page))
        .route("/legal.js", get(legal_script))
        .route(&admin_path, get(admin_page))
        .route("/extension", get(extension_page))
        .route("/cdz-extension.zip", get(extension_zip))
        .route("/styles.css", get(styles))
        .route("/project.css", get(project_styles))
        .route("/assets/{*file}", get(project_asset))
        .route("/app.js", get(script))
        .route("/admin.js", get(admin_script))
        .route("/sheet.js", get(sheet_script))
        .route("/vendor/katex/{*file}", get(vendor_asset))
        .route("/manifest.webmanifest", get(manifest))
        .route("/sw.js", get(service_worker))
        .route("/icon.svg", get(icon_svg))
        .route("/s/{code}", get(sheet_page))
        .route("/s/{code}/txt", get(sheet_txt))
        .route("/sitemap.xml", get(sitemap))
        .route("/robots.txt", get(robots))
        .route("/healthz", get(health))
        .route("/api/meta", get(meta))
        .route("/api/solve", post(solve))
        .route("/api/retry", post(retry))
        .route("/api/feedback", post(feedback))
        .route("/api/correct", post(correct))
        .route("/api/sheet", post(sheet_create))
        .route("/api/sheet/{code}", delete(sheet_delete))
        .route("/api/ext/pair/start", post(ext_pair_start))
        .route("/api/ext/pair/claim", post(ext_pair_claim))
        .route("/api/ext/poll", post(ext_poll))
        .route("/api/ext/push", post(ext_push))
        .route("/api/ext/unlink", post(ext_unlink))
        .route("/api/vault/db", get(vault_db))
        .route("/api/vault/json", get(vault_json))
        .route("/api/admin/overview", get(admin_overview))
        .route("/api/admin/recent", get(admin_recent))
        .route(
            "/api/admin/answer/{id}",
            get(admin_answer)
                .post(admin_update_answer)
                .delete(admin_delete_answer),
        )
        .route("/api/admin/backup", get(admin_backup))
        .fallback(not_found)
        .layer(middleware::from_fn_with_state(
            state.clone(),
            extension_cors,
        ))
        .layer(middleware::from_fn_with_state(
            state.clone(),
            global_rate_limit,
        ))
        .layer(middleware::from_fn(security_headers))
        .layer(DefaultBodyLimit::max(12 * 1024 * 1024))
        .with_state(state)
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::config::Config;
    use crate::service::AppCtx;

    #[test]
    fn api_writes_reject_cross_site_and_non_json_requests() {
        let mut headers = HeaderMap::new();
        headers.insert(header::CONTENT_TYPE, HeaderValue::from_static("application/json; charset=utf-8"));
        headers.insert(header::ORIGIN, HeaderValue::from_static("https://attacker.example"));
        assert_eq!(validate_api_write(&Method::POST, "/api/solve", &headers, "https://cdzgive.click").unwrap_err().status, 403);
        headers.insert(header::ORIGIN, HeaderValue::from_static("null"));
        assert!(validate_api_write(&Method::POST, "/api/solve", &headers, "https://cdzgive.click").is_err());
        headers.insert(header::ORIGIN, HeaderValue::from_static("https://cdzgive.click"));
        assert!(validate_api_write(&Method::POST, "/api/solve", &headers, "https://cdzgive.click").is_ok());
        headers.insert(header::CONTENT_TYPE, HeaderValue::from_static("text/plain"));
        assert_eq!(validate_api_write(&Method::POST, "/api/solve", &headers, "https://cdzgive.click").unwrap_err().status, 415);
        headers.remove(header::CONTENT_TYPE);
        assert!(validate_api_write(&Method::DELETE, "/api/sheet/test", &headers, "https://cdzgive.click").is_ok());
        headers.remove(header::ORIGIN);
        headers.insert(header::CONTENT_TYPE, HeaderValue::from_static("application/json"));
        assert!(validate_api_write(&Method::POST, "/api/solve", &headers, "https://cdzgive.click").is_ok());
    }

    #[test]
    fn cors_rejects_malformed_extension_origins_and_userinfo() {
        for origin in ["chrome-extension://", "chrome-extension://evil.invalid", "chrome-extension://abcdefghijklmnopabcdefghijklmnop/path", "https://cdzgive.click@evil.example", "https://cdzgive.click/?x=1", "https://cdzgive.click.evil.example"] {
            assert!(!allowed_cors_origin(origin, "https://cdzgive.click"), "accepted {origin}");
        }
    }

    #[test]
    fn daily_permit_prevents_parallel_overdraw_and_refunds_failures() {
        let limits = std::sync::Mutex::new(Limits::new(1));
        {
            let _pending = DailyPermit::reserve(&limits, "test").unwrap();
            assert!(DailyPermit::reserve(&limits, "test").is_err());
            assert_eq!(limits.lock().unwrap().remaining("test"), 0);
        }
        assert_eq!(limits.lock().unwrap().remaining("test"), 1);
        let mut done = DailyPermit::reserve(&limits, "test").unwrap(); done.commit(); drop(done);
        assert_eq!(limits.lock().unwrap().remaining("test"), 0);
    }

    #[test]
    fn old_permit_does_not_refund_a_new_daily_window() {
        let limits = std::sync::Mutex::new(Limits::new(1));
        let old = DailyPermit::reserve(&limits, "test").unwrap();
        limits.lock().unwrap().buckets.get_mut("test").unwrap().reset_at += Duration::from_secs(60);
        drop(old);
        assert_eq!(limits.lock().unwrap().remaining("test"), 0);
    }

    #[test]
    fn upload_rejects_svg_and_disguised_images() {
        assert!(data_url("data:image/svg+xml;base64,PHN2Zy8+").is_err());
        assert!(data_url("data:image/png;base64,PHN2Zy8+").is_err());
        assert!(data_url("data:image/jpeg;base64,/9j/AAAA").is_ok());
        assert!(crate::assets::katex("../../.env").is_none());
        assert!(crate::assets::katex("katex.min.js").is_some());
        assert!(crate::assets::katex("auto-render.min.js").is_some());
    }

    #[tokio::test]
    async fn live_router_enforces_security_headers_and_write_validation() {
        let (state, dir) = test_web_state("test-admin-secret");
        let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
        let addr = listener.local_addr().unwrap();
        let app = build(state.ctx.clone());
        let server = tokio::spawn(async move { axum::serve(listener, app.into_make_service_with_connect_info::<SocketAddr>()).await.unwrap(); });
        let client = reqwest::Client::new(); let base = format!("http://{addr}");
        let response = client.get(&base).send().await.unwrap();
        let csp = response.headers().get(header::CONTENT_SECURITY_POLICY).unwrap().to_str().unwrap();
        assert!(csp.contains("script-src 'none';")); assert!(!csp.contains("unsafe-inline"));
        let blocked = client.post(format!("{base}/api/solve")).header("Origin", "https://attacker.example").header("Content-Type", "application/json").body("{}").send().await.unwrap();
        assert_eq!(blocked.status(), StatusCode::FORBIDDEN); assert_eq!(blocked.headers()[header::CACHE_CONTROL], "no-store");
        let wrong_type = client.post(format!("{base}/api/solve")).header("Content-Type", "text/plain").body("{}").send().await.unwrap();
        assert_eq!(wrong_type.status(), StatusCode::UNSUPPORTED_MEDIA_TYPE);
        let admin = client.get(format!("{base}/api/admin/overview")).send().await.unwrap();
        assert_eq!(admin.status(), StatusCode::FORBIDDEN); assert_eq!(admin.headers()[header::CACHE_CONTROL], "no-store");
        let asset = client.get(format!("{base}/vendor/katex/fonts/KaTeX_Main-Regular.woff2")).send().await.unwrap();
        assert_eq!(asset.status(), StatusCode::OK);
        let font = client.get(format!("{base}/assets/golos-text-cyrillic.woff2")).send().await.unwrap();
        assert_eq!(font.status(), StatusCode::OK);
        assert_eq!(font.headers()[header::CONTENT_TYPE], "font/woff2");
        assert!(crate::assets::project("../.env").is_none());
        server.abort(); let _ = server.await; drop(state); std::fs::remove_dir_all(dir).ok();
    }

    fn test_web_state(admin_token: &str) -> (WebState, std::path::PathBuf) {
        let nanos = SystemTime::now()
            .duration_since(UNIX_EPOCH)
            .unwrap()
            .as_nanos();
        let dir = std::env::temp_dir().join(format!("cdz-web-test-{nanos}"));
        std::fs::create_dir_all(&dir).unwrap();
        let mut config = Config::from_env();
        config.data_dir = dir.clone();
        config.admin_token = admin_token.to_string();
        config.db_export_key = "v".repeat(128);
        config.action_secret = "test-action-secret-value".to_string();
        let ctx = Arc::new(AppCtx::new(config).unwrap());
        let state = WebState {
            limits: std::sync::Mutex::new(Limits::new(30)),
            correction_limits: std::sync::Mutex::new(Limits::new(60)),
            feedback_limits: std::sync::Mutex::new(WindowLimits::new(120, 3600)),
            sheet_limits: std::sync::Mutex::new(WindowLimits::new(60, 3600)),
            pair_limits: std::sync::Mutex::new(WindowLimits::new(15, 900)),
            ext_poll_limits: std::sync::Mutex::new(WindowLimits::new(90, 60)),
            ext_push_limits: std::sync::Mutex::new(WindowLimits::new(60, 600)),
            admin_fail_limits: std::sync::Mutex::new(WindowLimits::new(5, 900)),
            solve_burst_limits: std::sync::Mutex::new(WindowLimits::new(15, 60)),
            vault_fail_limits: std::sync::Mutex::new(WindowLimits::new(3, 3600)),
            global_limits: std::sync::Mutex::new(WindowLimits::new(120, 60)),
            ctx,
        };
        (state, dir)
    }

    #[test]
    fn trusts_xff_last_hop_only_from_loopback() {
        let mut headers = HeaderMap::new();
        headers.insert(
            "x-forwarded-for",
            HeaderValue::from_static("1.1.1.1, 203.0.113.9"),
        );

        let local: SocketAddr = "127.0.0.1:54321".parse().unwrap();
        assert_eq!(client_ip(&headers, Some(local)), "203.0.113.9");

        let direct: SocketAddr = "198.51.100.77:54321".parse().unwrap();
        assert_eq!(client_ip(&headers, Some(direct)), "198.51.100.77");
    }

    #[test]
    fn constant_time_equality_works() {
        assert!(constant_time_eq(b"secret-123", b"secret-123"));
        assert!(!constant_time_eq(b"secret-123", b"secret-124"));
        assert!(!constant_time_eq(b"secret", b"secret-123"));
    }

    #[test]
    fn slugifies_russian_questions_cleanly() {
        assert_eq!(
            slugify("Сколько будет 15 умножить на 6?"),
            "skolko-budet-15-umnozhit-na-6"
        );
    }

    #[test]
    fn limits_peek_does_not_decrement_until_consume() {
        let mut limits = Limits::new(5);
        assert_eq!(limits.remaining("1.2.3.4"), 5);
        assert_eq!(limits.peek("1.2.3.4").unwrap(), 5);
        assert_eq!(limits.remaining("1.2.3.4"), 5);
        assert_eq!(limits.consume("1.2.3.4"), 4);
        assert_eq!(limits.remaining("1.2.3.4"), 4);
    }

    #[test]
    fn json_ld_escapes_script_close_tags() {
        let ld = json!({ "text": "</script><script>alert(1)</script>" });
        let serialized = safe_json_ld(&ld);
        assert!(!serialized.contains("</script>"));
        assert!(serialized.contains(r"<\/script>"));
    }

    #[test]
    fn cors_allows_only_extensions_and_public_origin() {
        assert!(allowed_cors_origin(
            "chrome-extension://abcdefghijklmnopabcdefghijklmnop",
            "https://cdzgive.click"
        ));
        assert!(allowed_cors_origin(
            "moz-extension://12345678-1234-1234-1234-123456789abc",
            "https://cdzgive.click"
        ));
        assert!(allowed_cors_origin(
            "https://cdzgive.click",
            "https://cdzgive.click/"
        ));
        assert!(!allowed_cors_origin(
            "https://evil.example",
            "https://cdzgive.click"
        ));
        assert!(!allowed_cors_origin("", "https://cdzgive.click"));
    }

    #[test]
    fn window_limits_blocks_after_cap() {
        let mut wl = WindowLimits::new(3, 60);
        assert_eq!(wl.hit("1.1.1.1").unwrap(), 2);
        assert_eq!(wl.hit("1.1.1.1").unwrap(), 1);
        assert_eq!(wl.hit("1.1.1.1").unwrap(), 0);
        assert!(wl.hit("1.1.1.1").is_err());
        assert!(wl.peek_ok("1.1.1.1").is_err());
        wl.clear("1.1.1.1");
        assert!(wl.peek_ok("1.1.1.1").is_ok());
    }

    #[test]
    fn admin_rejects_query_token_and_locks_out_bruteforce() {
        let (state, dir) = test_web_state("super-secret-admin-token");
        let empty = HeaderMap::new();

        for _ in 0..5 {
            let err = check_admin_ip(&state, &empty, "203.0.113.55").unwrap_err();
            assert_eq!(err.status, 403);
        }

        let mut good = HeaderMap::new();
        good.insert(
            "x-admin-token",
            HeaderValue::from_static("super-secret-admin-token"),
        );
        let locked = check_admin_ip(&state, &good, "203.0.113.55").unwrap_err();
        assert_eq!(locked.status, 429);

        assert!(check_admin_ip(&state, &good, "203.0.113.99").is_ok());

        std::fs::remove_dir_all(&dir).ok();
    }

    #[test]
    fn cors_allows_session_and_write_key_headers() {
        let mut headers = HeaderMap::new();
        apply_cors_headers(&mut headers, "chrome-extension://abcdef");
        let allow_methods = headers
            .get(header::ACCESS_CONTROL_ALLOW_METHODS)
            .unwrap()
            .to_str()
            .unwrap();
        let allow_headers = headers
            .get(header::ACCESS_CONTROL_ALLOW_HEADERS)
            .unwrap()
            .to_str()
            .unwrap();
        assert!(allow_methods.contains("DELETE"));
        assert!(allow_headers.contains("X-CDZ-Session"));
        assert!(allow_headers.contains("X-CDZ-Write-Key"));
    }

    #[test]
    fn vault_key_requires_header_and_locks_out_after_3_fails() {
        let (state, dir) = test_web_state("adm");
        let mut bad = HeaderMap::new();
        bad.insert("x-db-key", HeaderValue::from_static("wrong"));

        for _ in 0..3 {
            let err = check_vault_key(&state, &bad, "198.51.100.10").unwrap_err();
            assert_eq!(err.status, 403);
        }

        let mut good = HeaderMap::new();
        let valid_key = "v".repeat(128);
        good.insert("x-db-key", HeaderValue::from_str(&valid_key).unwrap());
        let locked = check_vault_key(&state, &good, "198.51.100.10").unwrap_err();
        assert_eq!(locked.status, 429);

        assert!(check_vault_key(&state, &good, "198.51.100.11").is_ok());
        std::fs::remove_dir_all(&dir).ok();
    }

    #[test]
    fn action_token_verifies_only_matching_id() {
        let (state, dir) = test_web_state("adm");
        let tok42 = service::answer_action_token(&state.ctx, 42);
        assert!(service::verify_action_token(&state.ctx, 42, &tok42));
        assert!(!service::verify_action_token(&state.ctx, 43, &tok42));
        assert!(!service::verify_action_token(&state.ctx, 42, ""));
        std::fs::remove_dir_all(&dir).ok();
    }

    #[test]
    fn cleans_display_question_from_mesh_chrome_and_dropdown_dump() {
        let raw = "АВ\nАртемьев\nОтображение медиа\nЗадание 2\nВыберите подходящий вариант в выпадающем списке\nПрочитайте текст и вставьте слова.\nЛимфатические узлы работают как [Пропуск 1: биологические | химические] фильтры.\nВыпадающие списки:\nПропуск 1: биологические | химические";
        let cleaned = service::clean_question_for_display(raw);
        assert!(!cleaned.contains("АВ"));
        assert!(!cleaned.contains("Артемьев"));
        assert!(!cleaned.contains("Отображение медиа"));
        assert!(!cleaned.contains("Выпадающие списки:"));
        assert!(cleaned.contains("[Пропуск 1]"));
        assert!(!cleaned.contains("биологические | химические"));

        let math_raw = "Задание №0 76680 DIF: 2 GRP: 1 Решите неравенство: $\\displaystyle 10a+9&gt;7a+4$ и [Пропуск 1: > | <] [Поле 1]\nПоля для ввода ответа: Поле 1";
        let math_cleaned = service::clean_question_for_display(math_raw);
        assert!(!math_cleaned.contains("76680 DIF:"));
        assert!(!math_cleaned.contains("\\displaystyle"));
        assert!(!math_cleaned.contains("&gt;"));
        assert!(!math_cleaned.contains("Поля для ввода ответа:"));
        assert!(math_cleaned.contains("10a+9>7a+4"));
        assert!(math_cleaned.contains("[Пропуск 1]"));
        assert!(math_cleaned.contains("[Поле 1]"));
    }

    #[test]
    fn render_sheet_html_renders_safe_task_photo_and_skips_svg() {
        let mut jpeg_raw = vec![0xFF, 0xD8, 0xFF, 0xE0, 0x00, 0x10, b'J', b'F', b'I', b'F'];
        jpeg_raw.extend_from_slice(&[0x01; 54]);
        let valid_jpeg = format!(
            "data:image/jpeg;base64,{}",
            base64::engine::general_purpose::STANDARD.encode(jpeg_raw)
        );
        let sheet = SharedSheet {
            code: "testSheet123456".to_string(),
            title: "Неравенства".to_string(),
            source_label: "01math".to_string(),
            items: vec![
                SheetItem {
                    task_num: Some(1),
                    subject: "Математика".to_string(),
                    question: "Решите неравенство: 10a + 9 > 7a + 4".to_string(),
                    options: vec![],
                    answer: "a > -5/3".to_string(),
                    answer_indexes: vec![],
                    explanation: "ok".to_string(),
                    cached: false,
                    task_image: valid_jpeg.clone(),
                },
                SheetItem {
                    task_num: Some(2),
                    subject: "Математика".to_string(),
                    question: "Второе задание".to_string(),
                    options: vec![],
                    answer: "42".to_string(),
                    answer_indexes: vec![],
                    explanation: "".to_string(),
                    cached: false,
                    task_image: "data:image/svg+xml;base64,PHN2Zz48L3N2Zz4=".to_string(),
                },
            ],
            created_at: 1,
            updated_at: 1,
            expires_at: 9999999999,
        };

        let html = render_sheet_html(&sheet, "https://cdzgive.click");
        assert_eq!(html.matches("<figure class=\"sheet-photo\">").count(), 1);
        assert!(html.contains(&valid_jpeg));
        assert!(!html.contains("data:image/svg+xml"));
        assert!(!html.contains("PHN2Zz48L3N2Zz4="));
        assert!(html.contains("/vendor/katex/auto-render.min.js"));
        assert!(!html.contains("fonts.gstatic.com"));
        assert!(!html.contains("cdn.jsdelivr.net"));
        for path in ["katex.min.js", "auto-render.min.js", "katex.min.css"] {
            assert!(crate::assets::katex(path).is_some());
        }
    }
}
