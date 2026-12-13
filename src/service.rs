use std::collections::HashMap;
use std::sync::{Arc, Mutex};
use std::time::{Duration, Instant};

use serde::{Deserialize, Serialize};
use sha2::{Digest, Sha256};
use tokio::sync::Semaphore;

use crate::ai::{self, Ai, Solution, Task};
use crate::config::Config;
use crate::error::AppError;
use crate::matcher;
use crate::store::{
    self, now_unix, Answer, CorrectionResult, NewAnswer, SharedSheet, Store,
};

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct ExtCommand {
    pub id: u64,
    pub action: String,
    pub task_num: Option<u32>,
    pub created_at: u64,
}

#[derive(Debug, Clone, Default, Serialize, Deserialize)]
pub struct ExtTabStatus {
    #[serde(default)]
    pub page_title: String,
    #[serde(default)]
    pub mode: String,
    #[serde(default)]
    pub active_task: Option<u32>,
    #[serde(default)]
    pub total_tasks: usize,
    #[serde(default)]
    pub solved_count: usize,
    #[serde(default)]
    pub busy: bool,
    #[serde(default)]
    pub sheet_code: String,
    #[serde(default)]
    pub updated_at: u64,
}

struct PendingPair {
    claim_hash: String,
    chat_id: Option<i64>,
    username: String,
    expires_at: u64,
}

struct ExtBridgeInner {
    next_cmd_id: u64,
    pending_pairs: HashMap<String, PendingPair>,
    commands: HashMap<String, Vec<ExtCommand>>,
    statuses: HashMap<String, ExtTabStatus>,
}

pub struct ExtBridge {
    inner: Mutex<ExtBridgeInner>,
}

impl ExtBridge {
    pub fn new() -> Self {
        Self {
            inner: Mutex::new(ExtBridgeInner {
                next_cmd_id: 1,
                pending_pairs: HashMap::new(),
                commands: HashMap::new(),
                statuses: HashMap::new(),
            }),
        }
    }

    pub fn create_pending_pair(&self, pair_code: &str, claim_hash: &str, ttl_secs: u64) {
        let now = now_unix();
        let mut guard = self.inner.lock().unwrap();
        guard.pending_pairs.retain(|_, p| p.expires_at >= now);
        if guard.pending_pairs.len() >= 2000 {
            let mut keys: Vec<(String, u64)> = guard
                .pending_pairs
                .iter()
                .map(|(k, p)| (k.clone(), p.expires_at))
                .collect();
            keys.sort_by_key(|(_, exp)| *exp);
            for (k, _) in keys.into_iter().take(guard.pending_pairs.len() - 1900) {
                guard.pending_pairs.remove(&k);
            }
        }
        guard.pending_pairs.insert(
            pair_code.to_string(),
            PendingPair {
                claim_hash: claim_hash.to_string(),
                chat_id: None,
                username: String::new(),
                expires_at: now.saturating_add(ttl_secs),
            },
        );
    }

    pub fn confirm_pending_pair(
        &self,
        pair_code: &str,
        chat_id: i64,
        username: &str,
    ) -> Result<(), &'static str> {
        let now = now_unix();
        let mut guard = self.inner.lock().unwrap();
        guard.pending_pairs.retain(|_, p| p.expires_at >= now);
        let pair = guard
            .pending_pairs
            .get_mut(pair_code.trim())
            .ok_or("Код привязки истёк или не найден. Нажмите «Подключить Telegram-бот» в расширении заново.")?;
        if let Some(existing) = pair.chat_id {
            if existing != chat_id {
                return Err("Этот код привязки уже использован другим аккаунтом.");
            }
        }
        pair.chat_id = Some(chat_id);
        pair.username = username.chars().take(80).collect();
        Ok(())
    }

    pub fn claim_pending_pair(
        &self,
        pair_code: &str,
        claim_hash: &str,
    ) -> Result<Option<(i64, String)>, &'static str> {
        let now = now_unix();
        let clean_code = pair_code.trim();
        let mut guard = self.inner.lock().unwrap();
        guard.pending_pairs.retain(|_, p| p.expires_at >= now);
        let Some(pair) = guard.pending_pairs.get(clean_code) else {
            return Err("Код привязки истёк или уже использован.");
        };
        if !store::constant_time_eq(pair.claim_hash.as_bytes(), claim_hash.as_bytes()) {
            return Err("Неверный ключ подтверждения.");
        }
        let Some(chat_id) = pair.chat_id else {
            return Ok(None);
        };
        let username = pair.username.clone();
        guard.pending_pairs.remove(clean_code);
        Ok(Some((chat_id, username)))
    }

    pub fn enqueue(&self, session_hash: &str, action: &str, task_num: Option<u32>) -> ExtCommand {
        let now = now_unix();
        let mut guard = self.inner.lock().unwrap();
        let cmd = ExtCommand {
            id: guard.next_cmd_id,
            action: action.to_string(),
            task_num,
            created_at: now,
        };
        guard.next_cmd_id = guard.next_cmd_id.saturating_add(1);
        let queue = guard.commands.entry(session_hash.to_string()).or_default();
        queue.retain(|item| now.saturating_sub(item.created_at) <= 180);
        queue.push(cmd.clone());
        if queue.len() > 20 {
            let excess = queue.len() - 20;
            queue.drain(0..excess);
        }
        cmd
    }

    pub fn drain(&self, session_hash: &str) -> Vec<ExtCommand> {
        let now = now_unix();
        let mut guard = self.inner.lock().unwrap();
        let mut items = guard.commands.remove(session_hash).unwrap_or_default();
        items.retain(|item| now.saturating_sub(item.created_at) <= 180);
        items
    }

    pub fn update_status(&self, session_hash: &str, mut status: ExtTabStatus) {
        let now = now_unix();
        status.page_title = status.page_title.trim().chars().take(120).collect();
        status.mode = status.mode.trim().chars().take(24).collect();
        status.sheet_code = status.sheet_code.trim().chars().take(64).collect();
        status.updated_at = now;
        let mut guard = self.inner.lock().unwrap();
        if guard.statuses.len() > 4096 {
            guard
                .statuses
                .retain(|_, s| now.saturating_sub(s.updated_at) <= 3600);
        }
        guard.statuses.insert(session_hash.to_string(), status);
    }

    pub fn status(&self, session_hash: &str) -> Option<ExtTabStatus> {
        let guard = self.inner.lock().unwrap();
        guard.statuses.get(session_hash).cloned()
    }

    pub fn clear_session(&self, session_hash: &str) {
        let mut guard = self.inner.lock().unwrap();
        guard.commands.remove(session_hash);
        guard.statuses.remove(session_hash);
    }
}

pub struct AppCtx {
    pub config: Config,
    pub store: Store,
    pub ai: Ai,
    pub ocr_ready: bool,
    pub ext_bridge: ExtBridge,
    pub http: reqwest::Client,
    pub ai_semaphore: Arc<Semaphore>,
}

pub type Ctx = Arc<AppCtx>;

impl AppCtx {
    pub fn new(config: Config) -> Result<Self, AppError> {
        let store = Store::load(&config.data_dir)?;
        let ai = Ai::new(&config);
        let ocr_ready = ai::check_ocr_available(&config.tesseract_cmd);
        let http = reqwest::Client::builder()
            .connect_timeout(Duration::from_secs(5))
            .timeout(Duration::from_secs(20))
            .build()
            .map_err(|error| AppError::internal(format!("HTTP client: {error}")))?;
        Ok(Self {
            config,
            store,
            ai,
            ocr_ready,
            ext_bridge: ExtBridge::new(),
            http,
            ai_semaphore: Arc::new(Semaphore::new(6)),
        })
    }
}

#[derive(Debug, Serialize)]
pub struct PublicAnswer {
    pub id: u64,
    pub action_token: String,
    pub question: String,
    pub subject: String,
    pub options: Vec<String>,
    pub answer: String,
    pub answer_index: i32,
    pub answer_indexes: Vec<usize>,
    pub explanation: String,
    pub confidence: f64,
    pub cached: bool,
    pub status: String,
    pub uses: u64,
    pub source: String,
    pub model: String,
    pub task_image: String,
}

#[derive(Debug, Serialize)]
pub struct SolveResult {
    pub cached: bool,
    pub score: f64,
    pub elapsed_ms: u64,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub remaining_limit: Option<u32>,
    pub answer: PublicAnswer,
}

pub fn answer_action_token(ctx: &Ctx, id: u64) -> String {
    let hex = store::sha256_hex(&format!("{}:ans:{id}", ctx.config.action_secret));
    hex.chars().take(32).collect()
}

pub fn verify_action_token(ctx: &Ctx, id: u64, supplied: &str) -> bool {
    let expected = answer_action_token(ctx, id);
    let clean = supplied.trim();
    !clean.is_empty() && store::constant_time_eq(expected.as_bytes(), clean.as_bytes())
}

pub fn public_answer(ctx: &Ctx, answer: &Answer) -> PublicAnswer {
    public(ctx, answer, answer.is_cached())
}

fn public(ctx: &Ctx, answer: &Answer, cached: bool) -> PublicAnswer {
    let mut answer_indexes = answer.answer_indexes.clone();
    if answer_indexes.is_empty()
        && answer.answer_index >= 0
        && (answer.answer_index as usize) < answer.options.len()
    {
        answer_indexes.push(answer.answer_index as usize);
    }
    PublicAnswer {
        id: answer.id,
        action_token: answer_action_token(ctx, answer.id),
        question: clean_question_for_display(&answer.question),
        subject: answer.subject.clone(),
        options: answer.options.clone(),
        answer: answer.answer.clone(),
        answer_index: answer.answer_index,
        answer_indexes,
        explanation: answer.explanation.clone(),
        confidence: answer.confidence,
        cached,
        status: answer.status.clone(),
        uses: answer.uses,
        source: if cached {
            "db".to_string()
        } else {
            "ai".to_string()
        },
        model: answer.model.clone(),
        task_image: answer.task_image.clone(),
    }
}

fn maybe_backfill_task_image(ctx: &Ctx, answer: &mut Answer, clean_img: &str) {
    if answer.task_image.is_empty() && !clean_img.is_empty() {
        if let Some(attached) = ctx.store.attach_task_image(answer.id, clean_img) {
            answer.task_image = attached;
        }
    }
}

fn from_cache(mut answer: Answer, score: f64, ctx: &Ctx, started: Instant) -> SolveResult {
    ctx.store.mark_used(answer.id);
    answer.uses += 1;
    SolveResult {
        cached: true,
        score,
        elapsed_ms: started.elapsed().as_millis() as u64,
        remaining_limit: None,
        answer: public(ctx, &answer, true),
    }
}

fn fingerprint(image: &[u8]) -> String {
    let digest = Sha256::digest(image);
    let mut out = String::with_capacity(64);
    for byte in digest {
        out.push_str(&format!("{byte:02x}"));
    }
    out
}

fn validate_image(ctx: &Ctx, image: &[u8]) -> Result<(), AppError> {
    if image.len() < 512 {
        return Err(AppError::new(
            400,
            "bad_image",
            "Файл слишком маленький или повреждён.",
        ));
    }
    if image.len() > ctx.config.max_image_bytes {
        let max_mb = (ctx.config.max_image_bytes / (1024 * 1024)).max(1);
        return Err(AppError::new(
            413,
            "too_large",
            format!("Скриншот слишком большой (максимум {max_mb} МБ)."),
        ));
    }
    Ok(())
}

fn validate_text(text: &str) -> Result<&str, AppError> {
    let question = text.trim();
    let length = question.chars().count();
    if length < 10 {
        return Err(AppError::new(
            400,
            "too_short",
            "Слишком короткое задание — впишите его полностью.",
        ));
    }
    if length > 6000 {
        return Err(AppError::new(
            413,
            "too_long",
            "Задание слишком длинное (максимум 6000 символов).",
        ));
    }
    Ok(question)
}

/// Быстрая проверка отпечатка скриншота в подтверждённом кэше без вызова ИИ и без траты лимита.
pub fn lookup_image_cache(
    ctx: &Ctx,
    image: &[u8],
    task_image: &str,
    channel: &str,
) -> Result<Option<SolveResult>, AppError> {
    let started = Instant::now();
    validate_image(ctx, image)?;
    let hash = fingerprint(image);
    let clean_img = store::sanitize_task_image(task_image);
    if let Some(mut answer) = ctx.store.find_by_fingerprint(&hash) {
        maybe_backfill_task_image(ctx, &mut answer, &clean_img);
        let elapsed_ms = started.elapsed().as_millis() as u64;
        log(channel, "fingerprint", answer.id, 1.0, elapsed_ms);
        return Ok(Some(from_cache(answer, 1.0, ctx, started)));
    }
    Ok(None)
}

/// Быстрая проверка текстового задания в подтверждённом кэше без вызова ИИ и без траты лимита.
pub fn lookup_text_cache(
    ctx: &Ctx,
    text: &str,
    task_image: &str,
    channel: &str,
) -> Result<Option<SolveResult>, AppError> {
    let started = Instant::now();
    let question = validate_text(text)?;
    let (stem, _) = matcher::split_question_options(question);
    let text_threshold = ctx.config.cache_threshold.max(0.88);
    let clean_img = store::sanitize_task_image(task_image);
    if let Some((mut answer, score)) = ctx.store.best_match(&stem, text_threshold) {
        maybe_backfill_task_image(ctx, &mut answer, &clean_img);
        let elapsed_ms = started.elapsed().as_millis() as u64;
        log(channel, "text", answer.id, score, elapsed_ms);
        return Ok(Some(from_cache(answer, score, ctx, started)));
    }
    Ok(None)
}

/// Конвейер решения скриншота.
pub async fn solve_image(
    ctx: &Ctx,
    image: &[u8],
    mime: &str,
    hint: &str,
    task_image: &str,
    channel: &str,
) -> Result<SolveResult, AppError> {
    let started = Instant::now();
    validate_image(ctx, image)?;

    let clean_img = store::sanitize_task_image(task_image);
    let hash = fingerprint(image);
    if let Some(mut answer) = ctx.store.find_by_fingerprint(&hash) {
        maybe_backfill_task_image(ctx, &mut answer, &clean_img);
        let elapsed_ms = started.elapsed().as_millis() as u64;
        log(channel, "fingerprint", answer.id, 1.0, elapsed_ms);
        return Ok(from_cache(answer, 1.0, ctx, started));
    }

    let vision_res = {
        let _permit = ctx
            .ai_semaphore
            .acquire()
            .await
            .map_err(|_| AppError::internal("busy"))?;
        ctx.ai.extract_and_solve(image, mime, hint).await
    };

    match vision_res {
        Ok(vis) => {
            if let Some((mut answer, score)) = ctx
                .store
                .best_match(&vis.task.question, ctx.config.cache_threshold)
            {
                ctx.store.link_fingerprint(answer.id, hash);
                maybe_backfill_task_image(ctx, &mut answer, &clean_img);
                let elapsed_ms = started.elapsed().as_millis() as u64;
                log(channel, "question", answer.id, score, elapsed_ms);
                return Ok(from_cache(answer, score, ctx, started));
            }

            let saved = persist_pending(ctx, &vis.task, &vis.solution, Some(hash), &clean_img)?;
            let elapsed_ms = started.elapsed().as_millis() as u64;
            log(channel, "vision-new", saved.id, 1.0, elapsed_ms);
            Ok(SolveResult {
                cached: false,
                score: 1.0,
                elapsed_ms,
                remaining_limit: None,
                answer: public(ctx, &saved, false),
            })
        }
        Err(error) if error.code == "not_detected" => Err(error),
        Err(vision_error) => {
            let trimmed_hint = hint.trim();
            let (mut task, cache_kind, new_kind) = if trimmed_hint.chars().count() >= 20 {
                eprintln!("[ai] однопроходное vision не сработало ({vision_error}), решаю по тексту со страницы");
                let limited: String = trimmed_hint.chars().take(6000).collect();
                let (stem, options) = matcher::split_question_options(&limited);
                (
                    Task {
                        subject: String::new(),
                        question: stem,
                        options,
                    },
                    "hint-cache",
                    "hint-fallback",
                )
            } else {
                eprintln!("[ai] однопроходное vision не сработало ({vision_error}), пробую OCR");
                let ocr_task = {
                    let _permit = ctx
                        .ai_semaphore
                        .acquire()
                        .await
                        .map_err(|_| AppError::internal("busy"))?;
                    ctx.ai.extract_ocr(image, mime).await
                }
                .map_err(|ocr_error| {
                    AppError::new(
                        422,
                        "recognize_failed",
                        format!(
                            "Не удалось прочитать скриншот. Vision: {vision_error}. OCR: {ocr_error}"
                        ),
                    )
                })?;
                (ocr_task, "question-ocr", "ocr-new")
            };

            if let Some((mut answer, score)) = ctx
                .store
                .best_match(&task.question, ctx.config.cache_threshold)
            {
                ctx.store.link_fingerprint(answer.id, hash);
                maybe_backfill_task_image(ctx, &mut answer, &clean_img);
                let elapsed_ms = started.elapsed().as_millis() as u64;
                log(channel, cache_kind, answer.id, score, elapsed_ms);
                return Ok(from_cache(answer, score, ctx, started));
            }

            let (solution, detected_subject) = {
                let _permit = ctx
                    .ai_semaphore
                    .acquire()
                    .await
                    .map_err(|_| AppError::internal("busy"))?;
                ctx.ai
                    .solve(&task.question, &task.options, &task.subject)
                    .await?
            };
            if task.subject.is_empty() && !detected_subject.is_empty() {
                task.subject = detected_subject;
            }
            let saved = persist_pending(ctx, &task, &solution, Some(hash), &clean_img)?;
            let elapsed_ms = started.elapsed().as_millis() as u64;
            log(channel, new_kind, saved.id, 1.0, elapsed_ms);
            Ok(SolveResult {
                cached: false,
                score: 1.0,
                elapsed_ms,
                remaining_limit: None,
                answer: public(ctx, &saved, false),
            })
        }
    }
}

/// Решение задания, присланного текстом (без скриншота).
pub async fn solve_text(
    ctx: &Ctx,
    text: &str,
    task_image: &str,
    channel: &str,
) -> Result<SolveResult, AppError> {
    let started = Instant::now();
    let question = validate_text(text)?;

    let (stem, options) = matcher::split_question_options(question);
    let text_threshold = ctx.config.cache_threshold.max(0.88);
    let clean_img = store::sanitize_task_image(task_image);

    if let Some((mut answer, score)) = ctx.store.best_match(&stem, text_threshold) {
        maybe_backfill_task_image(ctx, &mut answer, &clean_img);
        let elapsed_ms = started.elapsed().as_millis() as u64;
        log(channel, "text", answer.id, score, elapsed_ms);
        return Ok(from_cache(answer, score, ctx, started));
    }

    let (solution, detected_subject) = {
        let _permit = ctx
            .ai_semaphore
            .acquire()
            .await
            .map_err(|_| AppError::internal("busy"))?;
        ctx.ai.solve(&stem, &options, "").await?
    };
    let task = Task {
        subject: detected_subject,
        question: stem,
        options,
    };
    let saved = persist_pending(ctx, &task, &solution, None, &clean_img)?;
    let elapsed_ms = started.elapsed().as_millis() as u64;
    log(channel, "text-new", saved.id, 1.0, elapsed_ms);
    Ok(SolveResult {
        cached: false,
        score: 1.0,
        elapsed_ms,
        remaining_limit: None,
        answer: public(ctx, &saved, false),
    })
}

/// Перерешивает задание другой моделью при жалобе «Неверно».
pub async fn retry_answer(ctx: &Ctx, id: u64, channel: &str) -> Result<SolveResult, AppError> {
    let started = Instant::now();
    let prev = ctx
        .store
        .find_by_id(id)
        .ok_or_else(|| AppError::new(404, "not_found", "Ответ не найден"))?;

    ctx.store.vote(id, false);

    let (solution, detected_subject) = {
        let _permit = ctx
            .ai_semaphore
            .acquire()
            .await
            .map_err(|_| AppError::internal("busy"))?;
        ctx.ai
            .solve_retry(
                &prev.question,
                &prev.options,
                &prev.subject,
                &prev.answer,
                &prev.model,
            )
            .await?
    };

    let task = Task {
        subject: if prev.subject.is_empty() {
            detected_subject
        } else {
            prev.subject.clone()
        },
        question: prev.question.clone(),
        options: prev.options.clone(),
    };
    let saved = persist_pending(ctx, &task, &solution, prev.fingerprint.clone(), &prev.task_image)?;
    let elapsed_ms = started.elapsed().as_millis() as u64;
    println!(
        "[solve] channel={channel} source=ai-retry prev_id={id} id={} elapsed_ms={elapsed_ms}",
        saved.id
    );
    Ok(SolveResult {
        cached: false,
        score: 1.0,
        elapsed_ms,
        remaining_limit: None,
        answer: public(ctx, &saved, false),
    })
}

pub fn search_answers(
    ctx: &Ctx,
    query: &str,
    subject: Option<&str>,
    limit: usize,
) -> Vec<PublicAnswer> {
    ctx.store
        .search(query, subject, limit)
        .iter()
        .map(|answer| public(ctx, answer, true))
        .collect()
}

pub fn correct_answer(
    ctx: &Ctx,
    id: u64,
    answer: &str,
    answer_indexes: Vec<usize>,
    explanation: Option<&str>,
) -> Result<CorrectionResult, AppError> {
    let trimmed = answer.trim();
    if trimmed.is_empty() {
        return Err(AppError::new(400, "empty_answer", "Укажите правильный ответ."));
    }
    if trimmed.chars().count() > 2000 {
        return Err(AppError::new(
            400,
            "too_long",
            "Ответ слишком длинный (максимум 2000 символов).",
        ));
    }

    ctx.store
        .correct(id, trimmed, answer_indexes, explanation)
        .ok_or_else(|| AppError::new(404, "not_found", "Ответ не найден"))
}

fn persist_pending(
    ctx: &Ctx,
    task: &Task,
    solution: &Solution,
    hash: Option<String>,
    task_image: &str,
) -> Result<Answer, AppError> {
    ctx.store.save(NewAnswer {
        fingerprint: hash,
        question: &task.question,
        subject: &task.subject,
        options: &task.options,
        answer: &solution.answer,
        answer_index: solution.answer_index,
        answer_indexes: &solution.answer_indexes,
        explanation: &solution.explanation,
        confidence: solution.confidence,
        source: "ai",
        model: &solution.model,
        status: "pending",
        task_image,
    })
}

pub fn feedback(ctx: &Ctx, id: u64, helpful: bool) -> Result<Answer, AppError> {
    ctx.store
        .vote(id, helpful)
        .ok_or_else(|| AppError::new(404, "not_found", "Ответ не найден"))
}

/// Человекочитаемый TXT для скачивания на сайте и в Telegram.
pub fn answer_txt(answer: &Answer, site: &str) -> String {
    let mut out = String::new();
    out.push_str("Решу ЦДЗ — готовый ответ\n");
    out.push_str("========================\n\n");

    if !answer.subject.is_empty() {
        out.push_str(&format!("Предмет: {}\n\n", answer.subject));
    }

    out.push_str("Задание:\n");
    out.push_str(answer.question.trim());
    out.push_str("\n\n");

    if !answer.options.is_empty() {
        out.push_str("Варианты ответа:\n");
        for (index, option) in answer.options.iter().enumerate() {
            let is_correct = if !answer.answer_indexes.is_empty() {
                answer.answer_indexes.contains(&index)
            } else {
                index as i32 == answer.answer_index
            };
            let mark = if is_correct { "✅" } else { "·" };
            out.push_str(&format!("{mark} {}. {}\n", index + 1, option));
        }
        out.push('\n');
    }

    out.push_str("Правильный ответ:\n");
    out.push_str(answer.answer.trim());
    out.push_str("\n\n");

    if !answer.explanation.is_empty() {
        out.push_str("Объяснение:\n");
        out.push_str(answer.explanation.trim());
        out.push_str("\n\n");
    }

    out.push_str("— — —\n");
    if !answer.model.is_empty() {
        out.push_str(&format!("Модель: {}\n", answer.model));
    }
    out.push_str(&format!("Сайт: {site}\n"));

    out
}

/// Очищает текст задания от служебной шапки МЭШ и отладочного дампа выпадающих списков/полей ввода.
pub fn clean_question_for_display(raw: &str) -> String {
    matcher::clean_question(raw)
}

/// TXT-сводка для расшаренной страницы ответов `/s/{code}/txt`.
pub fn sheet_txt(sheet: &SharedSheet, site: &str) -> String {
    let mut out = String::new();
    out.push_str(&format!("РешуЦДЗ — {}\n", sheet.title));
    if !sheet.source_label.is_empty() {
        out.push_str(&format!("Источник: {}\n", sheet.source_label));
    }
    out.push_str(&format!("Заданий: {}\n", sheet.items.len()));
    out.push_str("========================================\n\n");

    for (idx, item) in sheet.items.iter().enumerate() {
        let num_label = item
            .task_num
            .map(|n| format!("Задание №{n}"))
            .unwrap_or_else(|| format!("Задание {}", idx + 1));
        if item.subject.is_empty() {
            out.push_str(&format!("{num_label}\n"));
        } else {
            out.push_str(&format!("{num_label} ({})\n", item.subject));
        }

        let display_q = clean_question_for_display(&item.question);
        if !display_q.is_empty() {
            out.push_str(&display_q);
            out.push_str("\n\n");
        }

        if !item.options.is_empty() {
            for (oi, opt) in item.options.iter().enumerate() {
                let mark = if item.answer_indexes.contains(&oi) {
                    "✅"
                } else {
                    "·"
                };
                out.push_str(&format!("  {mark} {}. {}\n", oi + 1, opt));
            }
            out.push('\n');
        }

        out.push_str(&format!("Ответ: {}\n", item.answer.trim()));
        if !item.explanation.is_empty() {
            out.push_str(&format!("Объяснение: {}\n", item.explanation.trim()));
        }
        out.push_str("\n----------------------------------------\n\n");
    }

    let base = site.trim_end_matches('/');
    out.push_str(&format!("Страница ответов: {base}/s/{}\n", sheet.code));
    out
}

fn log(channel: &str, kind: &str, id: u64, score: f64, elapsed_ms: u64) {
    println!(
        "[solve] channel={channel} source={kind} id={id} score={score:.2} elapsed_ms={elapsed_ms}"
    );
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn splits_numbered_options() {
        let (stem, options) = matcher::split_question_options(
            "Укажите верное утверждение:\n1) первое\n2) второе\n3) третье",
        );
        assert_eq!(stem, "Укажите верное утверждение:");
        assert_eq!(options, ["первое", "второе", "третье"]);
    }

    #[test]
    fn splits_dash_options() {
        let (stem, options) = matcher::split_question_options("Что больше?\n- 2 + 2\n- 3 + 3");
        assert_eq!(stem, "Что больше?");
        assert_eq!(options, ["2 + 2", "3 + 3"]);
    }

    #[test]
    fn splits_inline_options() {
        let (stem, options) = matcher::split_question_options(
            "Задание: сколько будет 7 умножить на 8?\n1)54 2)56 3)64",
        );
        assert_eq!(stem, "Задание: сколько будет 7 умножить на 8?");
        assert_eq!(options, ["54", "56", "64"]);
    }

    #[test]
    fn keeps_plain_question_whole() {
        let text = "Решите уравнение 2x + 5 = 13. Ответ запишите числом.";
        let (stem, options) = matcher::split_question_options(text);
        assert_eq!(stem, text);
        assert!(options.is_empty());
    }

    #[test]
    fn sentence_with_dot_is_not_an_option() {
        let text = "Всё, что окружало Есенина\nи с ним соприкасалось.\nВыберите ответ.";
        let (_, options) = matcher::split_question_options(text);
        assert!(options.is_empty());
    }

    #[test]
    fn ext_bridge_pairing_and_command_queue_lifecycle() {
        let bridge = ExtBridge::new();
        let claim_hash = store::sha256_hex("secret-claim-123");
        bridge.create_pending_pair("pair-abc", &claim_hash, 600);

        // Claim before Telegram confirmation -> Ok(None)
        assert_eq!(bridge.claim_pending_pair("pair-abc", &claim_hash).unwrap(), None);

        // Wrong claim hash -> Err
        let wrong_hash = store::sha256_hex("wrong-claim");
        assert!(bridge.claim_pending_pair("pair-abc", &wrong_hash).is_err());

        // Telegram confirms
        bridge.confirm_pending_pair("pair-abc", 4242, "pupil").unwrap();
        // Second confirmation from a different chat_id is rejected
        assert!(bridge.confirm_pending_pair("pair-abc", 9999, "attacker").is_err());

        // Claim succeeds and burns the pair code
        let claimed = bridge.claim_pending_pair("pair-abc", &claim_hash).unwrap();
        assert_eq!(claimed, Some((4242, "pupil".to_string())));
        assert!(bridge.claim_pending_pair("pair-abc", &claim_hash).is_err());

        // Status & command queue
        let sess_hash = store::sha256_hex("session-secret-xyz");
        bridge.update_status(
            &sess_hash,
            ExtTabStatus {
                page_title: "Тест МЭШ".to_string(),
                mode: "auto".to_string(),
                active_task: Some(2),
                total_tasks: 5,
                solved_count: 2,
                busy: true,
                sheet_code: "sheet123456789".to_string(),
                updated_at: 0,
            },
        );
        let st = bridge.status(&sess_hash).unwrap();
        assert_eq!(st.mode, "auto");
        assert!(st.updated_at > 0);

        bridge.enqueue(&sess_hash, "walk_all", None);
        bridge.enqueue(&sess_hash, "solve_num", Some(3));
        let drained = bridge.drain(&sess_hash);
        assert_eq!(drained.len(), 2);
        assert_eq!(drained[0].action, "walk_all");
        assert_eq!(drained[1].task_num, Some(3));
        assert!(bridge.drain(&sess_hash).is_empty());

        bridge.clear_session(&sess_hash);
        assert!(bridge.status(&sess_hash).is_none());
    }
}
