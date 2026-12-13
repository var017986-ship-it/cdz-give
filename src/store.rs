use std::collections::{BTreeMap, HashMap, HashSet};
use std::fs::{self, File};
use std::io::{BufRead, BufReader};
use std::path::{Path, PathBuf};
use std::sync::{Mutex, RwLock};
use std::time::{SystemTime, UNIX_EPOCH};

use base64::Engine as _;
use rusqlite::{params, Connection, Row};
use serde::{Deserialize, Serialize};
use sha2::{Digest, Sha256};

use crate::error::AppError;
use crate::matcher;

const SCHEMA: &str = r#"
CREATE TABLE IF NOT EXISTS answers (
    id             INTEGER PRIMARY KEY AUTOINCREMENT,
    fingerprint    TEXT,
    question       TEXT    NOT NULL,
    question_norm  TEXT    NOT NULL,
    subject        TEXT    NOT NULL DEFAULT '',
    options        TEXT    NOT NULL DEFAULT '[]',
    answer         TEXT    NOT NULL,
    answer_index   INTEGER NOT NULL DEFAULT -1,
    answer_indexes TEXT    NOT NULL DEFAULT '[]',
    explanation    TEXT    NOT NULL DEFAULT '',
    confidence     REAL    NOT NULL DEFAULT 0.6,
    source         TEXT    NOT NULL DEFAULT '',
    model          TEXT    NOT NULL DEFAULT '',
    votes_up       INTEGER NOT NULL DEFAULT 0,
    votes_down     INTEGER NOT NULL DEFAULT 0,
    uses           INTEGER NOT NULL DEFAULT 0,
    status         TEXT    NOT NULL DEFAULT 'active',
    created_at     INTEGER NOT NULL DEFAULT 0,
    task_image     TEXT    NOT NULL DEFAULT ''
);
CREATE INDEX IF NOT EXISTS answers_fingerprint ON answers(fingerprint);
CREATE INDEX IF NOT EXISTS answers_norm        ON answers(question_norm);
CREATE INDEX IF NOT EXISTS answers_status      ON answers(status);

CREATE TABLE IF NOT EXISTS shared_sheets (
    code            TEXT PRIMARY KEY,
    write_key_hash  TEXT NOT NULL,
    title           TEXT NOT NULL DEFAULT '',
    source_label    TEXT NOT NULL DEFAULT '',
    items_json      TEXT NOT NULL DEFAULT '[]',
    created_at      INTEGER NOT NULL DEFAULT 0,
    updated_at      INTEGER NOT NULL DEFAULT 0,
    expires_at      INTEGER NOT NULL DEFAULT 0
);
CREATE INDEX IF NOT EXISTS shared_sheets_expires ON shared_sheets(expires_at);

CREATE TABLE IF NOT EXISTS tg_sessions (
    session_hash    TEXT PRIMARY KEY,
    chat_id         INTEGER NOT NULL,
    tg_username     TEXT NOT NULL DEFAULT '',
    last_sheet_code TEXT NOT NULL DEFAULT '',
    created_at      INTEGER NOT NULL DEFAULT 0,
    last_seen_at    INTEGER NOT NULL DEFAULT 0
);
CREATE INDEX IF NOT EXISTS tg_sessions_chat ON tg_sessions(chat_id);
"#;

pub fn sha256_hex(input: &str) -> String {
    let digest = Sha256::digest(input.as_bytes());
    let mut out = String::with_capacity(64);
    for byte in digest {
        out.push_str(&format!("{byte:02x}"));
    }
    out
}

pub fn constant_time_eq(a: &[u8], b: &[u8]) -> bool {
    if a.len() != b.len() {
        return false;
    }
    let mut diff = 0u8;
    for (x, y) in a.iter().zip(b.iter()) {
        diff |= x ^ y;
    }
    diff == 0
}

pub fn is_valid_token_id(value: &str) -> bool {
    let len = value.len();
    (12..=64).contains(&len)
        && value
            .bytes()
            .all(|b| b.is_ascii_alphanumeric() || b == b'-' || b == b'_')
}

fn truncate_chars(text: &str, max_chars: usize) -> String {
    let trimmed = text.trim();
    if trimmed.chars().count() <= max_chars {
        return trimmed.to_string();
    }
    trimmed.chars().take(max_chars).collect::<String>().trim().to_string()
}

fn csprng_base64url(conn: &Connection, bytes: usize) -> Result<String, AppError> {
    let n = bytes.clamp(8, 64) as i64;
    let blob: Vec<u8> = conn
        .query_row("SELECT randomblob(?1)", params![n], |row| row.get(0))
        .map_err(|error| AppError::internal(format!("CSPRNG: {error}")))?;
    Ok(base64::engine::general_purpose::URL_SAFE_NO_PAD.encode(&blob))
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq)]
pub struct SheetItem {
    #[serde(default)]
    pub task_num: Option<u32>,
    #[serde(default)]
    pub subject: String,
    #[serde(default)]
    pub question: String,
    #[serde(default)]
    pub options: Vec<String>,
    #[serde(default)]
    pub answer: String,
    #[serde(default)]
    pub answer_indexes: Vec<usize>,
    #[serde(default)]
    pub explanation: String,
    #[serde(default)]
    pub cached: bool,
    #[serde(default)]
    pub task_image: String,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct SharedSheet {
    pub code: String,
    pub title: String,
    pub source_label: String,
    pub items: Vec<SheetItem>,
    pub created_at: u64,
    pub updated_at: u64,
    pub expires_at: u64,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct TgSession {
    pub session_hash: String,
    pub chat_id: i64,
    pub tg_username: String,
    pub last_sheet_code: String,
    pub created_at: u64,
    pub last_seen_at: u64,
}

fn default_confidence() -> f64 {
    0.6
}

fn default_active() -> String {
    "active".to_string()
}

fn default_index() -> i32 {
    -1
}

#[derive(Clone, Debug, Serialize, Deserialize)]
pub struct Answer {
    pub id: u64,
    #[serde(default)]
    pub fingerprint: Option<String>,
    pub question: String,
    pub question_norm: String,
    #[serde(default)]
    pub subject: String,
    #[serde(default)]
    pub options: Vec<String>,
    pub answer: String,
    #[serde(default = "default_index")]
    pub answer_index: i32,
    #[serde(default)]
    pub answer_indexes: Vec<usize>,
    #[serde(default)]
    pub explanation: String,
    #[serde(default = "default_confidence")]
    pub confidence: f64,
    #[serde(default)]
    pub source: String,
    #[serde(default)]
    pub model: String,
    #[serde(default)]
    pub votes_up: u32,
    #[serde(default)]
    pub votes_down: u32,
    #[serde(default)]
    pub uses: u64,
    #[serde(default = "default_active")]
    pub status: String,
    #[serde(default)]
    pub created_at: u64,
    #[serde(default)]
    pub task_image: String,
}

impl Answer {
    /// Запись доступна в общем кэше: подтверждена пользователем (`verified`)
    /// или осталась от прежней версии базы (`active`).
    pub fn is_cached(&self) -> bool {
        self.status == "verified" || self.status == "active"
    }
}

/// Проверяет data URI задания: строго JPEG/PNG/WEBP в пределах разумного размера, без SVG/HTML/URL.
pub fn sanitize_task_image(raw: &str) -> String {
    let trimmed = raw.trim();
    if trimmed.is_empty() || trimmed.len() > 350_000 {
        return String::new();
    }

    let Some((prefix, payload)) = trimmed.split_once(";base64,") else {
        return String::new();
    };
    if !matches!(
        prefix,
        "data:image/jpeg" | "data:image/png" | "data:image/webp"
    ) {
        return String::new();
    }
    if payload.len() < 64
        || !payload
            .bytes()
            .all(|b| b.is_ascii_alphanumeric() || b == b'+' || b == b'/' || b == b'=')
    {
        return String::new();
    }
    let Ok(bytes) = base64::engine::general_purpose::STANDARD.decode(payload.as_bytes()) else {
        return String::new();
    };
    let valid_magic = match prefix {
        "data:image/jpeg" => bytes.len() >= 3 && bytes[0] == 0xFF && bytes[1] == 0xD8 && bytes[2] == 0xFF,
        "data:image/png" => bytes.len() >= 8 && bytes.starts_with(b"\x89PNG\r\n\x1a\n"),
        "data:image/webp" => {
            bytes.len() >= 12 && &bytes[0..4] == b"RIFF" && &bytes[8..12] == b"WEBP"
        }
        _ => false,
    };
    if !valid_magic {
        return String::new();
    }
    trimmed.to_string()
}

struct Entry {
    answer: Answer,
    match_norm: String,
    math_sig: Vec<String>,
    grams: HashSet<u64>,
    tokens: HashSet<String>,
    len: usize,
}

impl Entry {
    fn new(answer: Answer) -> Self {
        let match_norm = matcher::normalize_for_match(&answer.question);
        let math_sig = matcher::math_signature(&answer.question);
        let grams = matcher::grams(&match_norm);
        let tokens = matcher::tokens(&match_norm);
        let len = match_norm.chars().count();
        Self {
            answer,
            match_norm,
            math_sig,
            grams,
            tokens,
            len,
        }
    }
}

struct Inner {
    entries: Vec<Entry>,
    by_id: HashMap<u64, usize>,
    by_fingerprint: HashMap<String, usize>,
    by_norm: HashMap<String, usize>,
    /// Инвертированный индекс: триграмма → номера подтверждённых записей.
    gram_index: HashMap<u64, Vec<usize>>,
    next_id: u64,
}

impl Inner {
    fn rebuild_indexes(&mut self) {
        self.by_id.clear();
        self.by_fingerprint.clear();
        self.by_norm.clear();
        self.gram_index.clear();
        for (index, entry) in self.entries.iter().enumerate() {
            self.by_id.insert(entry.answer.id, index);
            if !entry.answer.is_cached() {
                continue;
            }
            if let Some(fingerprint) = &entry.answer.fingerprint {
                self.by_fingerprint.insert(fingerprint.clone(), index);
            }
            if !entry.match_norm.is_empty() {
                self.by_norm.insert(entry.match_norm.clone(), index);
            }
            for gram in &entry.grams {
                self.gram_index.entry(*gram).or_default().push(index);
            }
        }
    }

    fn index_cached_entry(&mut self, index: usize) {
        let (norm, fingerprint, grams) = {
            let entry = &self.entries[index];
            (
                entry.match_norm.clone(),
                entry.answer.fingerprint.clone(),
                entry.grams.iter().copied().collect::<Vec<_>>(),
            )
        };
        if !norm.is_empty() {
            self.by_norm.insert(norm, index);
        }
        if let Some(fp) = fingerprint {
            self.by_fingerprint.insert(fp, index);
        }
        for gram in grams {
            let postings = self.gram_index.entry(gram).or_default();
            if !postings.contains(&index) {
                postings.push(index);
            }
        }
    }
}

/// Хранилище ответов: SQLite на диске + индекс подтверждённых ответов в памяти.
pub struct Store {
    db_path: PathBuf,
    conn: Mutex<Connection>,
    inner: RwLock<Inner>,
}

pub struct NewAnswer<'a> {
    pub fingerprint: Option<String>,
    pub question: &'a str,
    pub subject: &'a str,
    pub options: &'a [String],
    pub answer: &'a str,
    pub answer_index: i32,
    pub answer_indexes: &'a [usize],
    pub explanation: &'a str,
    pub confidence: f64,
    pub source: &'a str,
    pub model: &'a str,
    pub status: &'a str,
    pub task_image: &'a str,
}

#[derive(Debug, Serialize)]
pub struct Stats {
    pub answers: usize,
    pub pending: usize,
    pub answers_total: usize,
    pub served: u64,
    pub votes_up: u64,
    pub votes_down: u64,
}

#[derive(Debug, Serialize)]
pub struct SubjectCount {
    pub name: String,
    pub count: usize,
}

#[derive(Debug, Serialize)]
pub struct AdminOverview {
    pub stats: Stats,
    pub subjects: Vec<SubjectCount>,
    pub models: Vec<SubjectCount>,
    pub statuses: Vec<SubjectCount>,
}

pub struct CorrectionResult {
    pub answer: Answer,
    pub saved_to_db: bool,
    pub created_suggestion: bool,
}

#[derive(Debug, Deserialize)]
pub struct AdminPatch {
    pub question: Option<String>,
    pub subject: Option<String>,
    pub options: Option<Vec<String>>,
    pub answer: Option<String>,
    pub answer_indexes: Option<Vec<usize>>,
    pub explanation: Option<String>,
    pub status: Option<String>,
}

fn sanitize_indexes(raw: &[usize], options_len: usize, fallback_index: i32) -> (Vec<usize>, i32) {
    let mut out: Vec<usize> = raw
        .iter()
        .copied()
        .filter(|&idx| idx < options_len)
        .collect();
    out.sort_unstable();
    out.dedup();
    if out.is_empty() && fallback_index >= 0 && (fallback_index as usize) < options_len {
        out.push(fallback_index as usize);
    }
    let first = out.first().copied().map(|idx| idx as i32).unwrap_or(-1);
    (out, first)
}

fn row_to_answer(row: &Row<'_>) -> rusqlite::Result<Answer> {
    let options_json: String = row.get("options")?;
    let options = serde_json::from_str::<Vec<String>>(&options_json).unwrap_or_default();
    let answer_index = row.get::<_, i64>("answer_index")? as i32;
    let indexes_json: String = row.get("answer_indexes")?;
    let parsed_indexes = serde_json::from_str::<Vec<usize>>(&indexes_json).unwrap_or_default();
    let (answer_indexes, normalized_index) =
        sanitize_indexes(&parsed_indexes, options.len(), answer_index);

    Ok(Answer {
        id: row.get::<_, i64>("id")? as u64,
        fingerprint: row.get("fingerprint")?,
        question: row.get("question")?,
        question_norm: row.get("question_norm")?,
        subject: row.get("subject")?,
        options,
        answer: row.get("answer")?,
        answer_index: normalized_index,
        answer_indexes,
        explanation: row.get("explanation")?,
        confidence: row.get("confidence")?,
        source: row.get("source")?,
        model: row.get("model")?,
        votes_up: row.get::<_, i64>("votes_up")? as u32,
        votes_down: row.get::<_, i64>("votes_down")? as u32,
        uses: row.get::<_, i64>("uses")? as u64,
        status: row.get("status")?,
        created_at: row.get::<_, i64>("created_at")? as u64,
        task_image: row
            .get::<_, Option<String>>("task_image")
            .ok()
            .flatten()
            .unwrap_or_default(),
    })
}

fn options_json(answer: &Answer) -> String {
    serde_json::to_string(&answer.options).unwrap_or_else(|_| "[]".to_string())
}

fn indexes_json(answer: &Answer) -> String {
    serde_json::to_string(&answer.answer_indexes).unwrap_or_else(|_| "[]".to_string())
}

fn insert_answer(conn: &Connection, answer: &Answer) -> Result<(), AppError> {
    conn.execute(
        "INSERT INTO answers (
            id, fingerprint, question, question_norm, subject, options, answer,
            answer_index, answer_indexes, explanation, confidence, source, model,
            votes_up, votes_down, uses, status, created_at, task_image
         ) VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?9, ?10, ?11, ?12, ?13, ?14, ?15, ?16, ?17, ?18, ?19)",
        params![
            answer.id as i64,
            answer.fingerprint,
            answer.question,
            answer.question_norm,
            answer.subject,
            options_json(answer),
            answer.answer,
            answer.answer_index as i64,
            indexes_json(answer),
            answer.explanation,
            answer.confidence,
            answer.source,
            answer.model,
            answer.votes_up as i64,
            answer.votes_down as i64,
            answer.uses as i64,
            answer.status,
            answer.created_at as i64,
            answer.task_image,
        ],
    )?;
    Ok(())
}

fn update_answer(conn: &Connection, answer: &Answer) -> Result<(), AppError> {
    conn.execute(
        "UPDATE answers SET
            fingerprint = ?1, question = ?2, question_norm = ?3, subject = ?4,
            options = ?5, answer = ?6, answer_index = ?7, answer_indexes = ?8,
            explanation = ?9, confidence = ?10, source = ?11, model = ?12,
            votes_up = ?13, votes_down = ?14, uses = ?15, status = ?16, created_at = ?17,
            task_image = ?18
         WHERE id = ?19",
        params![
            answer.fingerprint,
            answer.question,
            answer.question_norm,
            answer.subject,
            options_json(answer),
            answer.answer,
            answer.answer_index as i64,
            indexes_json(answer),
            answer.explanation,
            answer.confidence,
            answer.source,
            answer.model,
            answer.votes_up as i64,
            answer.votes_down as i64,
            answer.uses as i64,
            answer.status,
            answer.created_at as i64,
            answer.task_image,
            answer.id as i64,
        ],
    )?;
    Ok(())
}

fn ensure_columns(conn: &Connection) -> Result<(), AppError> {
    let mut stmt = conn.prepare("PRAGMA table_info(answers)")?;
    let cols: Vec<String> = stmt
        .query_map([], |row| row.get::<_, String>(1))?
        .collect::<rusqlite::Result<Vec<_>>>()?;
    drop(stmt);

    if !cols.iter().any(|name| name == "answer_indexes") {
        conn.execute_batch(
            "ALTER TABLE answers ADD COLUMN answer_indexes TEXT NOT NULL DEFAULT '[]';",
        )?;
    }
    if !cols.iter().any(|name| name == "task_image") {
        conn.execute_batch(
            "ALTER TABLE answers ADD COLUMN task_image TEXT NOT NULL DEFAULT '';",
        )?;
    }
    Ok(())
}

impl Store {
    pub fn load(data_dir: &Path) -> Result<Self, AppError> {
        fs::create_dir_all(data_dir)?;
        let db_path = data_dir.join("answers.db");

        let conn = Connection::open(&db_path)
            .map_err(|error| AppError::internal(format!("SQLite: {error}")))?;
        conn.execute_batch(
            "PRAGMA journal_mode = WAL;
             PRAGMA synchronous = NORMAL;
             PRAGMA busy_timeout = 5000;
             PRAGMA temp_store = MEMORY;",
        )
        .map_err(|error| AppError::internal(format!("SQLite: {error}")))?;
        conn.execute_batch(SCHEMA)
            .map_err(|error| AppError::internal(format!("SQLite: {error}")))?;
        ensure_columns(&conn)
            .map_err(|error| AppError::internal(format!("SQLite: {error}")))?;

        migrate_jsonl(&conn, data_dir)?;

        let mut stmt = conn
            .prepare(
                "SELECT id, fingerprint, question, question_norm, subject, options,
                        answer, answer_index, answer_indexes, explanation, confidence,
                        source, model, votes_up, votes_down, uses, status, created_at, task_image
                 FROM answers ORDER BY id",
            )
            .map_err(|error| AppError::internal(format!("SQLite: {error}")))?;

        let mut entries: Vec<Entry> = stmt
            .query_map([], row_to_answer)
            .map_err(|error| AppError::internal(format!("SQLite: {error}")))?
            .collect::<rusqlite::Result<Vec<_>>>()
            .map_err(|error| AppError::internal(format!("SQLite: {error}")))?
            .into_iter()
            .map(|mut answer| {
                if answer.question_norm.is_empty() {
                    answer.question_norm = matcher::normalize(&answer.question);
                }
                Entry::new(answer)
            })
            .collect();
        entries.sort_by_key(|entry| entry.answer.id);
        drop(stmt);

        let next_id = entries
            .iter()
            .map(|entry| entry.answer.id)
            .max()
            .unwrap_or(0)
            + 1;

        let mut inner = Inner {
            entries,
            by_id: HashMap::new(),
            by_fingerprint: HashMap::new(),
            by_norm: HashMap::new(),
            gram_index: HashMap::new(),
            next_id: next_id.max(1),
        };
        inner.rebuild_indexes();

        Ok(Self {
            db_path,
            conn: Mutex::new(conn),
            inner: RwLock::new(inner),
        })
    }

    pub fn location(&self) -> &Path {
        &self.db_path
    }

    #[cfg(test)]
    pub fn len(&self) -> usize {
        self.inner.read().unwrap().entries.len()
    }

    pub fn find_by_fingerprint(&self, fingerprint: &str) -> Option<Answer> {
        let inner = self.inner.read().unwrap();
        inner
            .by_fingerprint
            .get(fingerprint)
            .map(|index| inner.entries[*index].answer.clone())
            .filter(Answer::is_cached)
    }

    /// Поиск похожего подтверждённого задания в памяти по триграммам, словам и математической сигнатуре.
    pub fn best_match(&self, question: &str, threshold: f64) -> Option<(Answer, f64)> {
        let norm = matcher::normalize_for_match(question);
        if norm.chars().count() < 10 {
            return None;
        }
        let query_math = matcher::math_signature(question);
        let query_grams = matcher::grams(&norm);
        let query_tokens = matcher::tokens(&norm);
        let query_len = norm.chars().count();

        let inner = self.inner.read().unwrap();

        if let Some(index) = inner.by_norm.get(&norm) {
            let entry = &inner.entries[*index];
            if entry.answer.is_cached() && entry.math_sig == query_math {
                return Some((entry.answer.clone(), 1.0));
            }
        }

        let mut best: Option<(usize, f64)> = None;
        let mut shared_counts: HashMap<usize, u32> = HashMap::new();
        for gram in &query_grams {
            if let Some(postings) = inner.gram_index.get(gram) {
                for &index in postings {
                    *shared_counts.entry(index).or_insert(0) += 1;
                }
            }
        }
        let min_shared = (query_grams.len() / 6).max(2) as u32;

        for (index, shared) in shared_counts {
            if shared < min_shared {
                continue;
            }
            let entry = &inner.entries[index];
            if !entry.answer.is_cached() {
                continue;
            }
            if (!entry.math_sig.is_empty() || !query_math.is_empty())
                && entry.math_sig != query_math
            {
                continue;
            }
            let score = matcher::score(
                &entry.grams,
                &entry.tokens,
                entry.len,
                &query_grams,
                &query_tokens,
                query_len,
            );
            if score >= threshold && best.map_or(true, |(_, current)| score > current) {
                best = Some((index, score));
            }
        }

        best.map(|(index, score)| (inner.entries[index].answer.clone(), score))
    }

    /// Быстрый живой поиск по подтверждённым ответам (учитывает предмет, слова и триграммы).
    pub fn search(&self, query: &str, subject: Option<&str>, limit: usize) -> Vec<Answer> {
        let norm_q = matcher::normalize(query);
        let match_q = matcher::normalize_for_match(query);
        let target_subject = subject
            .map(matcher::normalize)
            .filter(|value| !value.is_empty());
        let cap = limit.clamp(1, 100);

        let inner = self.inner.read().unwrap();

        let subject_matches = |entry: &Entry| -> bool {
            match &target_subject {
                Some(subj) => matcher::normalize(&entry.answer.subject) == *subj,
                None => true,
            }
        };

        if norm_q.is_empty() && match_q.is_empty() {
            let mut items: Vec<Answer> = inner
                .entries
                .iter()
                .filter(|entry| entry.answer.is_cached() && subject_matches(entry))
                .map(|entry| entry.answer.clone())
                .collect();
            items.sort_by(|a, b| b.uses.cmp(&a.uses).then_with(|| b.id.cmp(&a.id)));
            items.truncate(cap);
            return items;
        }

        let effective_q = if !match_q.is_empty() { &match_q } else { &norm_q };
        let q_tokens = matcher::tokens(effective_q);
        let q_grams = if effective_q.chars().count() >= 3 {
            matcher::grams(effective_q)
        } else {
            HashSet::new()
        };

        let mut scored: Vec<(f64, usize)> = Vec::new();
        for (index, entry) in inner.entries.iter().enumerate() {
            if !entry.answer.is_cached() || !subject_matches(entry) {
                continue;
            }

            let mut score = 0.0f64;
            if (!norm_q.is_empty() && entry.answer.question_norm.contains(&norm_q))
                || (!match_q.is_empty() && entry.match_norm.contains(&match_q))
            {
                score += 1.2;
            }
            let ans_norm = matcher::normalize(&entry.answer.answer);
            if !norm_q.is_empty() && !ans_norm.is_empty() && ans_norm.contains(&norm_q) {
                score += 0.6;
            }
            if !q_tokens.is_empty() {
                let matched_tokens = q_tokens
                    .iter()
                    .filter(|qt| {
                        entry.tokens.contains(qt.as_str())
                            || (qt.chars().count() >= 3
                                && entry
                                    .tokens
                                    .iter()
                                    .any(|token| token.starts_with(qt.as_str())))
                    })
                    .count();
                score += 0.8 * (matched_tokens as f64 / q_tokens.len() as f64);
            }
            if !q_grams.is_empty() && !entry.grams.is_empty() {
                let shared = q_grams
                    .iter()
                    .filter(|gram| entry.grams.contains(*gram))
                    .count();
                score += 0.4 * (shared as f64 / q_grams.len() as f64);
            }

            if score > 0.15 {
                scored.push((score, index));
            }
        }

        scored.sort_by(|(sa, ia), (sb, ib)| {
            let a = &inner.entries[*ia].answer;
            let b = &inner.entries[*ib].answer;
            sb.total_cmp(sa)
                .then_with(|| b.uses.cmp(&a.uses))
                .then_with(|| b.id.cmp(&a.id))
        });
        scored.truncate(cap);
        scored
            .into_iter()
            .map(|(_, index)| inner.entries[index].answer.clone())
            .collect()
    }

    pub fn subjects(&self) -> Vec<SubjectCount> {
        let inner = self.inner.read().unwrap();
        let mut counts: HashMap<String, (String, usize)> = HashMap::new();
        for entry in &inner.entries {
            if !entry.answer.is_cached() {
                continue;
            }
            let name = entry.answer.subject.trim();
            if name.is_empty() {
                continue;
            }
            let key = matcher::normalize(name);
            let slot = counts
                .entry(key)
                .or_insert_with(|| (name.to_string(), 0usize));
            slot.1 += 1;
        }
        let mut out: Vec<SubjectCount> = counts
            .into_values()
            .map(|(name, count)| SubjectCount { name, count })
            .collect();
        out.sort_by(|a, b| b.count.cmp(&a.count).then_with(|| a.name.cmp(&b.name)));
        out
    }

    pub fn cached_all(&self) -> Vec<Answer> {
        let inner = self.inner.read().unwrap();
        let mut items: Vec<Answer> = inner
            .entries
            .iter()
            .filter(|entry| entry.answer.is_cached())
            .map(|entry| entry.answer.clone())
            .collect();
        items.sort_by(|a, b| b.id.cmp(&a.id));
        items
    }

    pub fn export_all_answers(&self) -> Vec<Answer> {
        let inner = self.inner.read().unwrap();
        let mut items: Vec<Answer> = inner
            .entries
            .iter()
            .map(|entry| entry.answer.clone())
            .collect();
        items.sort_by_key(|a| a.id);
        items
    }

    /// Сохраняет ответ. Новые ответы от ИИ сохраняются со статусом `pending`
    /// и попадают в общий кэш только после подтверждения пользователем (`vote(..., true)`).
    pub fn save(&self, input: NewAnswer<'_>) -> Result<Answer, AppError> {
        let norm = matcher::normalize(input.question);
        let match_norm = matcher::normalize_for_match(input.question);
        let math_sig = matcher::math_signature(input.question);
        if norm.is_empty() && match_norm.is_empty() {
            return Err(AppError::bad("Пустое задание"));
        }

        let clean_task_img = sanitize_task_image(input.task_image);
        let cache_immediately = input.status == "verified" || input.status == "active";

        let (answer, created, to_write) = {
            let mut inner = self.inner.write().unwrap();

            if cache_immediately {
                if let Some(index) = inner
                    .by_norm
                    .get(&match_norm)
                    .copied()
                    .filter(|&idx| inner.entries[idx].math_sig == math_sig)
                {
                    let mut changed = false;
                    if input.fingerprint.is_some()
                        && inner.entries[index].answer.fingerprint.is_none()
                    {
                        let fingerprint = input.fingerprint.clone().unwrap();
                        inner.entries[index].answer.fingerprint = Some(fingerprint.clone());
                        inner.by_fingerprint.insert(fingerprint, index);
                        changed = true;
                    }
                    if !clean_task_img.is_empty()
                        && inner.entries[index].answer.task_image.is_empty()
                    {
                        inner.entries[index].answer.task_image = clean_task_img.clone();
                        changed = true;
                    }

                    let current = inner.entries[index].answer.clone();
                    let to_write = changed.then(|| current.clone());
                    (current, false, to_write)
                } else {
                    let answer = build_new_answer(inner.next_id, &norm, &clean_task_img, input);
                    inner.next_id += 1;

                    let index = inner.entries.len();
                    inner.entries.push(Entry::new(answer.clone()));
                    inner.by_id.insert(answer.id, index);
                    inner.index_cached_entry(index);
                    (answer.clone(), true, Some(answer))
                }
            } else {
                let answer = build_new_answer(inner.next_id, &norm, &clean_task_img, input);
                inner.next_id += 1;

                let index = inner.entries.len();
                inner.entries.push(Entry::new(answer.clone()));
                inner.by_id.insert(answer.id, index);
                (answer.clone(), true, Some(answer))
            }
        };

        if let Some(snapshot) = to_write {
            let result = {
                let conn = self.conn.lock().unwrap();
                if created {
                    insert_answer(&conn, &snapshot)
                } else {
                    update_answer(&conn, &snapshot)
                }
            };
            if let Err(error) = result {
                eprintln!("[store] не удалось записать ответ в SQLite: {error}");
            }
        }

        Ok(answer)
    }

    /// Сохраняет чистое фото задания в существующую запись, если фото ещё не привязано.
    pub fn attach_task_image(&self, id: u64, raw_image: &str) -> Option<String> {
        let clean = sanitize_task_image(raw_image);
        if clean.is_empty() {
            return None;
        }
        let snapshot = {
            let mut inner = self.inner.write().unwrap();
            let index = inner.by_id.get(&id).copied()?;
            if !inner.entries[index].answer.task_image.is_empty() {
                return None;
            }
            inner.entries[index].answer.task_image = clean.clone();
            inner.entries[index].answer.clone()
        };

        if let Err(error) = update_answer(&self.conn.lock().unwrap(), &snapshot) {
            eprintln!("[store] не удалось сохранить фото задания: {error}");
        }
        Some(clean)
    }

    /// Привязывает хеш скриншота к уже подтверждённому ответу в базе.
    pub fn link_fingerprint(&self, id: u64, fingerprint: String) {
        let snapshot = {
            let mut inner = self.inner.write().unwrap();
            let Some(index) = inner.by_id.get(&id).copied() else {
                return;
            };
            if !inner.entries[index].answer.is_cached()
                || inner.entries[index].answer.fingerprint.is_some()
            {
                return;
            }
            inner.entries[index].answer.fingerprint = Some(fingerprint.clone());
            let snapshot = inner.entries[index].answer.clone();
            inner.by_fingerprint.insert(fingerprint, index);
            snapshot
        };

        if let Err(error) = update_answer(&self.conn.lock().unwrap(), &snapshot) {
            eprintln!("[store] не удалось привязать fingerprint: {error}");
        }
    }

    pub fn mark_used(&self, id: u64) {
        let snapshot = {
            let mut inner = self.inner.write().unwrap();
            let Some(index) = inner.by_id.get(&id).copied() else {
                return;
            };
            let entry = &mut inner.entries[index];
            entry.answer.uses += 1;
            entry.answer.clone()
        };

        if let Err(error) = update_answer(&self.conn.lock().unwrap(), &snapshot) {
            eprintln!("[store] не удалось обновить счётчик: {error}");
        }
    }

    /// Голос пользователя:
    /// - `helpful = true` переводит `pending`/`rejected` в `verified` и добавляет в общий кэш;
    /// - `helpful = false` переводит `pending` в `rejected`, а закэшированный ответ помечает `flagged`
    ///   после 2+ жалоб (когда жалоб не меньше, чем подтверждений).
    pub fn vote(&self, id: u64, helpful: bool) -> Option<Answer> {
        let snapshot = {
            let mut inner = self.inner.write().unwrap();
            let index = inner.by_id.get(&id).copied()?;
            let snapshot = apply_vote(&mut inner, index, helpful);
            snapshot
        };

        if let Err(error) = update_answer(&self.conn.lock().unwrap(), &snapshot) {
            eprintln!("[store] не удалось сохранить голос: {error}");
        }
        Some(snapshot)
    }

    /// Ручное исправление ответа пользователем:
    /// - для `pending`/`rejected` сразу обновляет запись и помечает `verified`;
    /// - для уже закэшированного ответа создаёт отдельное `pending`-предложение,
    ///   не перезаписывая проверенную запись без проверки модератора.
    pub fn correct(
        &self,
        id: u64,
        new_answer: &str,
        new_indexes: Vec<usize>,
        new_explanation: Option<&str>,
    ) -> Option<CorrectionResult> {
        let trimmed_ans = new_answer.trim();
        if trimmed_ans.is_empty() {
            return None;
        }

        enum WriteAction {
            Update(Answer),
            UpdateAndInsert(Answer, Answer),
        }

        let (result, write_action) = {
            let mut inner = self.inner.write().unwrap();
            let index = inner.by_id.get(&id).copied()?;
            let options_len = inner.entries[index].answer.options.len();
            let (clean_indexes, first_index) = sanitize_indexes(&new_indexes, options_len, -1);

            if !inner.entries[index].answer.is_cached() {
                {
                    let entry = &mut inner.entries[index];
                    entry.answer.answer = trimmed_ans.to_string();
                    entry.answer.answer_indexes = clean_indexes;
                    entry.answer.answer_index = first_index;
                    if let Some(expl) = new_explanation {
                        let expl = expl.trim();
                        if !expl.is_empty() {
                            entry.answer.explanation = expl.to_string();
                        }
                    }
                    entry.answer.source = "user-corrected".to_string();
                    entry.answer.status = "verified".to_string();
                    entry.answer.votes_up += 1;
                }
                inner.index_cached_entry(index);
                let snapshot = inner.entries[index].answer.clone();
                (
                    CorrectionResult {
                        answer: snapshot.clone(),
                        saved_to_db: true,
                        created_suggestion: false,
                    },
                    WriteAction::Update(snapshot),
                )
            } else {
                let updated_existing = apply_vote(&mut inner, index, false);
                let new_id = inner.next_id;
                inner.next_id += 1;

                let suggestion = Answer {
                    id: new_id,
                    fingerprint: updated_existing.fingerprint.clone(),
                    question: updated_existing.question.clone(),
                    question_norm: updated_existing.question_norm.clone(),
                    subject: updated_existing.subject.clone(),
                    options: updated_existing.options.clone(),
                    answer: trimmed_ans.to_string(),
                    answer_index: first_index,
                    answer_indexes: clean_indexes,
                    explanation: new_explanation
                        .map(str::trim)
                        .filter(|s| !s.is_empty())
                        .map(str::to_string)
                        .unwrap_or_else(|| updated_existing.explanation.clone()),
                    confidence: 0.5,
                    source: "user-suggestion".to_string(),
                    model: updated_existing.model.clone(),
                    votes_up: 0,
                    votes_down: 0,
                    uses: 0,
                    status: "pending".to_string(),
                    created_at: now_unix(),
                    task_image: updated_existing.task_image.clone(),
                };
                let new_idx = inner.entries.len();
                inner.entries.push(Entry::new(suggestion.clone()));
                inner.by_id.insert(new_id, new_idx);

                (
                    CorrectionResult {
                        answer: suggestion.clone(),
                        saved_to_db: false,
                        created_suggestion: true,
                    },
                    WriteAction::UpdateAndInsert(updated_existing, suggestion),
                )
            }
        };

        let conn = self.conn.lock().unwrap();
        match write_action {
            WriteAction::Update(snapshot) => {
                if let Err(error) = update_answer(&conn, &snapshot) {
                    eprintln!("[store] не удалось сохранить исправление: {error}");
                }
            }
            WriteAction::UpdateAndInsert(existing, suggestion) => {
                if let Err(error) = update_answer(&conn, &existing) {
                    eprintln!("[store] не удалось обновить запись при жалобе: {error}");
                }
                if let Err(error) = insert_answer(&conn, &suggestion) {
                    eprintln!("[store] не удалось сохранить предложение исправления: {error}");
                }
            }
        }

        Some(result)
    }

    pub fn stats(&self) -> Stats {
        let inner = self.inner.read().unwrap();
        compute_stats(&inner.entries)
    }

    pub fn admin_overview(&self) -> AdminOverview {
        let inner = self.inner.read().unwrap();
        let stats = compute_stats(&inner.entries);

        let mut subj_map: HashMap<String, (String, usize)> = HashMap::new();
        let mut model_map: HashMap<String, usize> = HashMap::new();
        let mut status_map: HashMap<String, usize> = HashMap::new();

        for entry in &inner.entries {
            let status_key = if entry.answer.status == "active" {
                "verified".to_string()
            } else {
                entry.answer.status.clone()
            };
            *status_map.entry(status_key).or_insert(0) += 1;

            let model_name = if entry.answer.model.trim().is_empty() {
                "—"
            } else {
                entry.answer.model.trim()
            };
            *model_map.entry(model_name.to_string()).or_insert(0) += 1;

            let subj = entry.answer.subject.trim();
            if !subj.is_empty() && entry.answer.is_cached() {
                let key = matcher::normalize(subj);
                let slot = subj_map
                    .entry(key)
                    .or_insert_with(|| (subj.to_string(), 0usize));
                slot.1 += 1;
            }
        }

        let mut subjects: Vec<SubjectCount> = subj_map
            .into_values()
            .map(|(name, count)| SubjectCount { name, count })
            .collect();
        subjects.sort_by(|a, b| b.count.cmp(&a.count).then_with(|| a.name.cmp(&b.name)));

        let mut models: Vec<SubjectCount> = model_map
            .into_iter()
            .map(|(name, count)| SubjectCount { name, count })
            .collect();
        models.sort_by(|a, b| b.count.cmp(&a.count).then_with(|| a.name.cmp(&b.name)));

        let mut statuses: Vec<SubjectCount> = status_map
            .into_iter()
            .map(|(name, count)| SubjectCount { name, count })
            .collect();
        statuses.sort_by(|a, b| b.count.cmp(&a.count).then_with(|| a.name.cmp(&b.name)));

        AdminOverview {
            stats,
            subjects,
            models,
            statuses,
        }
    }

    pub fn admin_list(
        &self,
        status_filter: Option<&str>,
        query: Option<&str>,
        limit: usize,
    ) -> Vec<Answer> {
        let status_filter = status_filter
            .map(str::trim)
            .filter(|s| !s.is_empty() && *s != "all");
        let query_norm = query.map(matcher::normalize).filter(|s| !s.is_empty());
        let query_match = query
            .map(matcher::normalize_for_match)
            .filter(|s| !s.is_empty());

        let inner = self.inner.read().unwrap();
        let mut items: Vec<Answer> = inner
            .entries
            .iter()
            .filter(|entry| {
                let a = &entry.answer;
                if let Some(st) = status_filter {
                    let ok = if st == "verified" {
                        a.is_cached()
                    } else {
                        a.status == st
                    };
                    if !ok {
                        return false;
                    }
                }
                if query_norm.is_some() || query_match.is_some() {
                    let in_q = query_norm
                        .as_deref()
                        .is_some_and(|q| a.question_norm.contains(q))
                        || query_match
                            .as_deref()
                            .is_some_and(|qm| entry.match_norm.contains(qm));
                    let in_a = query_norm
                        .as_deref()
                        .is_some_and(|q| matcher::normalize(&a.answer).contains(q));
                    let in_s = query_norm
                        .as_deref()
                        .is_some_and(|q| matcher::normalize(&a.subject).contains(q));
                    if !in_q && !in_a && !in_s {
                        return false;
                    }
                }
                true
            })
            .map(|entry| entry.answer.clone())
            .collect();

        items.sort_by(|a, b| b.id.cmp(&a.id));
        items.truncate(limit.clamp(1, 500));
        items
    }

    pub fn admin_update(&self, id: u64, patch: AdminPatch) -> Result<Option<Answer>, AppError> {
        if let Some(ref st) = patch.status {
            if !matches!(
                st.as_str(),
                "verified" | "active" | "pending" | "rejected" | "flagged"
            ) {
                return Err(AppError::bad("Недопустимый статус"));
            }
        }

        let updated = {
            let mut inner = self.inner.write().unwrap();
            let Some(index) = inner.by_id.get(&id).copied() else {
                return Ok(None);
            };
            let mut answer = inner.entries[index].answer.clone();

            if let Some(q) = patch.question {
                let q = q.trim();
                if !q.is_empty() {
                    answer.question = q.to_string();
                    answer.question_norm = matcher::normalize(q);
                }
            }
            if let Some(subj) = patch.subject {
                answer.subject = subj.trim().to_string();
            }
            if let Some(opts) = patch.options {
                answer.options = opts
                    .into_iter()
                    .map(|item| item.trim().to_string())
                    .filter(|item| !item.is_empty())
                    .take(12)
                    .collect();
            }
            if let Some(ans) = patch.answer {
                let ans = ans.trim();
                if !ans.is_empty() {
                    answer.answer = ans.to_string();
                }
            }
            let raw_indexes = patch.answer_indexes.unwrap_or_else(|| answer.answer_indexes.clone());
            let (clean_indexes, first_index) =
                sanitize_indexes(&raw_indexes, answer.options.len(), answer.answer_index);
            answer.answer_indexes = clean_indexes;
            answer.answer_index = first_index;

            if let Some(expl) = patch.explanation {
                answer.explanation = expl.trim().to_string();
            }
            if let Some(st) = patch.status {
                answer.status = st;
            }

            inner.entries[index] = Entry::new(answer.clone());
            inner.rebuild_indexes();
            answer
        };

        update_answer(&self.conn.lock().unwrap(), &updated)?;
        Ok(Some(updated))
    }

    pub fn delete(&self, id: u64) -> Result<bool, AppError> {
        let mut inner = self.inner.write().unwrap();
        let Some(index) = inner.by_id.get(&id).copied() else {
            return Ok(false);
        };
        {
            let conn = self.conn.lock().unwrap();
            conn.execute("DELETE FROM answers WHERE id = ?1", params![id as i64])?;
        }
        inner.entries.remove(index);
        inner.rebuild_indexes();
        Ok(true)
    }

    pub fn backup_to(&self, path: &Path) -> Result<(), AppError> {
        let conn = self.conn.lock().unwrap();
        conn.execute("VACUUM INTO ?1", params![path.to_string_lossy().to_string()])?;
        Ok(())
    }

    pub fn checkpoint(&self) {
        if let Ok(conn) = self.conn.lock() {
            let _ = conn.execute_batch("PRAGMA wal_checkpoint(PASSIVE);");
        }
    }

    pub fn find_by_id(&self, id: u64) -> Option<Answer> {
        let inner = self.inner.read().unwrap();
        inner
            .by_id
            .get(&id)
            .map(|index| inner.entries[*index].answer.clone())
    }

    pub fn generate_token(&self, bytes: usize) -> Result<String, AppError> {
        let conn = self.conn.lock().unwrap();
        csprng_base64url(&conn, bytes)
    }

    pub fn create_or_update_sheet(
        &self,
        code: Option<&str>,
        write_key: Option<&str>,
        title: &str,
        source_label: &str,
        items: Vec<SheetItem>,
        ttl_secs: u64,
    ) -> Result<(SharedSheet, Option<String>), AppError> {
        if items.is_empty() {
            return Err(AppError::new(
                400,
                "empty_sheet",
                "Список заданий для страницы пуст.",
            ));
        }

        let clean_title = {
            let t = truncate_chars(title, 160);
            if t.is_empty() {
                "Разбор ЦДЗ".to_string()
            } else {
                t
            }
        };
        let clean_source = truncate_chars(source_label, 80);

        let mut clean_items = Vec::with_capacity(items.len().min(100));
        for item in items.into_iter().take(100) {
            let question = truncate_chars(&item.question, 4000);
            let answer = truncate_chars(&item.answer, 2000);
            if question.is_empty() && answer.is_empty() {
                continue;
            }
            let options: Vec<String> = item
                .options
                .into_iter()
                .take(40)
                .map(|o| truncate_chars(&o, 400))
                .filter(|o| !o.is_empty())
                .collect();
            let answer_indexes: Vec<usize> = item
                .answer_indexes
                .into_iter()
                .filter(|&idx| idx < options.len())
                .take(40)
                .collect();
            clean_items.push(SheetItem {
                task_num: item.task_num,
                subject: truncate_chars(&item.subject, 80),
                question,
                options,
                answer,
                answer_indexes,
                explanation: truncate_chars(&item.explanation, 4000),
                cached: item.cached,
                task_image: sanitize_task_image(&item.task_image),
            });
        }

        if clean_items.is_empty() {
            return Err(AppError::new(
                400,
                "empty_sheet",
                "Не найдено ни одного заполненного задания.",
            ));
        }

        let items_json = serde_json::to_string(&clean_items)
            .map_err(|error| AppError::internal(format!("JSON: {error}")))?;
        let now = now_unix();
        let expires_at = if ttl_secs > 0 {
            now.saturating_add(ttl_secs)
        } else {
            0
        };

        let conn = self.conn.lock().unwrap();
        let _ = conn.execute(
            "DELETE FROM shared_sheets WHERE expires_at > 0 AND expires_at < ?1",
            params![now as i64],
        );

        let requested_code = code.map(str::trim).filter(|c| is_valid_token_id(c));
        if let Some(existing_code) = requested_code {
            let existing: Option<(String, u64, u64)> = match conn.query_row(
                "SELECT write_key_hash, created_at, expires_at FROM shared_sheets WHERE code = ?1",
                params![existing_code],
                |row| {
                    let hash: String = row.get(0)?;
                    let created_at: i64 = row.get(1)?;
                    let exp: i64 = row.get(2)?;
                    Ok((hash, created_at.max(0) as u64, exp.max(0) as u64))
                },
            ) {
                Ok(found) => Some(found),
                Err(rusqlite::Error::QueryReturnedNoRows) => None,
                Err(error) => return Err(AppError::internal(format!("SQLite: {error}"))),
            };

            if let Some((stored_hash, created_at, old_expires)) = existing {
                if old_expires == 0 || old_expires >= now {
                    let supplied = write_key.unwrap_or("").trim();
                    let supplied_hash = sha256_hex(supplied);
                    if supplied.is_empty()
                        || !constant_time_eq(stored_hash.as_bytes(), supplied_hash.as_bytes())
                    {
                        return Err(AppError::new(
                            403,
                            "forbidden",
                            "Нет прав на изменение этой страницы",
                        ));
                    }

                    conn.execute(
                        "UPDATE shared_sheets
                         SET title = ?1, source_label = ?2, items_json = ?3, updated_at = ?4, expires_at = ?5
                         WHERE code = ?6",
                        params![
                            clean_title,
                            clean_source,
                            items_json,
                            now as i64,
                            expires_at as i64,
                            existing_code
                        ],
                    )?;

                    return Ok((
                        SharedSheet {
                            code: existing_code.to_string(),
                            title: clean_title,
                            source_label: clean_source,
                            items: clean_items,
                            created_at,
                            updated_at: now,
                            expires_at,
                        },
                        None,
                    ));
                }
            }
        }

        let new_code = csprng_base64url(&conn, 16)?;
        let new_write_key = csprng_base64url(&conn, 24)?;
        let write_key_hash = sha256_hex(&new_write_key);

        conn.execute(
            "INSERT INTO shared_sheets
             (code, write_key_hash, title, source_label, items_json, created_at, updated_at, expires_at)
             VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8)",
            params![
                new_code,
                write_key_hash,
                clean_title,
                clean_source,
                items_json,
                now as i64,
                now as i64,
                expires_at as i64,
            ],
        )?;

        Ok((
            SharedSheet {
                code: new_code,
                title: clean_title,
                source_label: clean_source,
                items: clean_items,
                created_at: now,
                updated_at: now,
                expires_at,
            },
            Some(new_write_key),
        ))
    }

    pub fn find_sheet(&self, code: &str) -> Option<SharedSheet> {
        let code = code.trim();
        if !is_valid_token_id(code) {
            return None;
        }
        let now = now_unix();
        let conn = self.conn.lock().ok()?;
        let row: Result<(String, String, String, u64, u64, u64), rusqlite::Error> = conn.query_row(
            "SELECT title, source_label, items_json, created_at, updated_at, expires_at
             FROM shared_sheets WHERE code = ?1",
            params![code],
            |row| {
                let title: String = row.get(0)?;
                let source_label: String = row.get(1)?;
                let items_json: String = row.get(2)?;
                let created_at: i64 = row.get(3)?;
                let updated_at: i64 = row.get(4)?;
                let expires_at: i64 = row.get(5)?;
                Ok((
                    title,
                    source_label,
                    items_json,
                    created_at.max(0) as u64,
                    updated_at.max(0) as u64,
                    expires_at.max(0) as u64,
                ))
            },
        );
        let (title, source_label, items_json, created_at, updated_at, expires_at) = row.ok()?;
        if expires_at > 0 && expires_at < now {
            let _ = conn.execute("DELETE FROM shared_sheets WHERE code = ?1", params![code]);
            return None;
        }
        let items: Vec<SheetItem> = serde_json::from_str(&items_json).unwrap_or_default();
        Some(SharedSheet {
            code: code.to_string(),
            title,
            source_label,
            items,
            created_at,
            updated_at,
            expires_at,
        })
    }

    pub fn delete_sheet(&self, code: &str, write_key: &str) -> Result<bool, AppError> {
        let code = code.trim();
        if !is_valid_token_id(code) {
            return Ok(false);
        }
        let conn = self.conn.lock().unwrap();
        let stored_hash: String = match conn.query_row(
            "SELECT write_key_hash FROM shared_sheets WHERE code = ?1",
            params![code],
            |row| row.get(0),
        ) {
            Ok(h) => h,
            Err(rusqlite::Error::QueryReturnedNoRows) => return Ok(false),
            Err(error) => return Err(AppError::internal(format!("SQLite: {error}"))),
        };

        let supplied = write_key.trim();
        let supplied_hash = sha256_hex(supplied);
        if supplied.is_empty()
            || !constant_time_eq(stored_hash.as_bytes(), supplied_hash.as_bytes())
        {
            return Err(AppError::new(
                403,
                "forbidden",
                "Нет прав на удаление этой страницы",
            ));
        }

        let affected = conn.execute("DELETE FROM shared_sheets WHERE code = ?1", params![code])?;
        Ok(affected > 0)
    }

    pub fn save_tg_session(
        &self,
        session_hash: &str,
        chat_id: i64,
        tg_username: &str,
    ) -> Result<TgSession, AppError> {
        let clean_hash = session_hash.trim();
        if clean_hash.len() != 64 || !clean_hash.bytes().all(|b| b.is_ascii_hexdigit()) {
            return Err(AppError::internal("Некорректный хэш сессии"));
        }
        let clean_user = truncate_chars(tg_username, 80);
        let now = now_unix();
        let conn = self.conn.lock().unwrap();
        conn.execute(
            "DELETE FROM tg_sessions WHERE chat_id = ?1",
            params![chat_id],
        )?;
        conn.execute(
            "INSERT INTO tg_sessions
             (session_hash, chat_id, tg_username, last_sheet_code, created_at, last_seen_at)
             VALUES (?1, ?2, ?3, '', ?4, ?4)",
            params![clean_hash, chat_id, clean_user, now as i64],
        )?;
        Ok(TgSession {
            session_hash: clean_hash.to_string(),
            chat_id,
            tg_username: clean_user,
            last_sheet_code: String::new(),
            created_at: now,
            last_seen_at: now,
        })
    }

    pub fn find_tg_session_by_hash(&self, session_hash: &str) -> Option<TgSession> {
        let h = session_hash.trim();
        if h.len() != 64 || !h.bytes().all(|b| b.is_ascii_hexdigit()) {
            return None;
        }
        let conn = self.conn.lock().ok()?;
        conn.query_row(
            "SELECT session_hash, chat_id, tg_username, last_sheet_code, created_at, last_seen_at
             FROM tg_sessions WHERE session_hash = ?1",
            params![h],
            row_to_tg_session,
        )
        .ok()
    }

    pub fn find_tg_session_by_chat(&self, chat_id: i64) -> Option<TgSession> {
        let conn = self.conn.lock().ok()?;
        conn.query_row(
            "SELECT session_hash, chat_id, tg_username, last_sheet_code, created_at, last_seen_at
             FROM tg_sessions WHERE chat_id = ?1 ORDER BY last_seen_at DESC LIMIT 1",
            params![chat_id],
            row_to_tg_session,
        )
        .ok()
    }

    pub fn touch_tg_session(&self, session_hash: &str, last_sheet_code: Option<&str>) {
        let now = now_unix();
        if let Ok(conn) = self.conn.lock() {
            if let Some(code) = last_sheet_code.map(str::trim).filter(|c| is_valid_token_id(c)) {
                let _ = conn.execute(
                    "UPDATE tg_sessions SET last_seen_at = ?1, last_sheet_code = ?2 WHERE session_hash = ?3",
                    params![now as i64, code, session_hash],
                );
            } else {
                let _ = conn.execute(
                    "UPDATE tg_sessions SET last_seen_at = ?1 WHERE session_hash = ?2",
                    params![now as i64, session_hash],
                );
            }
        }
    }

    pub fn delete_tg_session_by_hash(&self, session_hash: &str) -> Result<bool, AppError> {
        let conn = self.conn.lock().unwrap();
        let affected = conn.execute(
            "DELETE FROM tg_sessions WHERE session_hash = ?1",
            params![session_hash],
        )?;
        Ok(affected > 0)
    }

    pub fn delete_tg_session_by_chat(&self, chat_id: i64) -> Result<bool, AppError> {
        let conn = self.conn.lock().unwrap();
        let affected = conn.execute(
            "DELETE FROM tg_sessions WHERE chat_id = ?1",
            params![chat_id],
        )?;
        Ok(affected > 0)
    }
}

fn row_to_tg_session(row: &Row<'_>) -> rusqlite::Result<TgSession> {
    let created_at: i64 = row.get(4)?;
    let last_seen_at: i64 = row.get(5)?;
    Ok(TgSession {
        session_hash: row.get(0)?,
        chat_id: row.get(1)?,
        tg_username: row.get(2)?,
        last_sheet_code: row.get(3)?,
        created_at: created_at.max(0) as u64,
        last_seen_at: last_seen_at.max(0) as u64,
    })
}

fn apply_vote(inner: &mut Inner, index: usize, helpful: bool) -> Answer {
    let mut promote = false;
    let mut remove_from_cache: Option<(String, Option<String>)> = None;

    {
        let entry = &mut inner.entries[index];
        if helpful {
            entry.answer.votes_up += 1;
            if !entry.answer.is_cached() {
                entry.answer.status = "verified".to_string();
                promote = true;
            }
        } else {
            entry.answer.votes_down += 1;
            if entry.answer.status == "pending" {
                entry.answer.status = "rejected".to_string();
            } else if entry.answer.is_cached()
                && entry.answer.votes_down >= 2
                && entry.answer.votes_down >= entry.answer.votes_up
            {
                entry.answer.status = "flagged".to_string();
                remove_from_cache = Some((
                    entry.match_norm.clone(),
                    entry.answer.fingerprint.clone(),
                ));
            }
        }
    }

    if promote {
        inner.index_cached_entry(index);
    }
    if let Some((norm, fp)) = remove_from_cache {
        if inner.by_norm.get(&norm) == Some(&index) {
            inner.by_norm.remove(&norm);
        }
        if let Some(fp) = fp {
            if inner.by_fingerprint.get(&fp) == Some(&index) {
                inner.by_fingerprint.remove(&fp);
            }
        }
    }

    inner.entries[index].answer.clone()
}

fn compute_stats(entries: &[Entry]) -> Stats {
    let mut stats = Stats {
        answers: 0,
        pending: 0,
        answers_total: entries.len(),
        served: 0,
        votes_up: 0,
        votes_down: 0,
    };
    for entry in entries {
        if entry.answer.is_cached() {
            stats.answers += 1;
        } else if entry.answer.status == "pending" {
            stats.pending += 1;
        }
        stats.served += entry.answer.uses;
        stats.votes_up += entry.answer.votes_up as u64;
        stats.votes_down += entry.answer.votes_down as u64;
    }
    stats
}

fn build_new_answer(id: u64, norm: &str, clean_task_image: &str, input: NewAnswer<'_>) -> Answer {
    let (answer_indexes, answer_index) = sanitize_indexes(
        input.answer_indexes,
        input.options.len(),
        input.answer_index,
    );
    Answer {
        id,
        fingerprint: input.fingerprint,
        question: input.question.trim().to_string(),
        question_norm: norm.to_string(),
        subject: input.subject.trim().to_string(),
        options: input.options.to_vec(),
        answer: input.answer.trim().to_string(),
        answer_index,
        answer_indexes,
        explanation: input.explanation.trim().to_string(),
        confidence: input.confidence.clamp(0.0, 1.0),
        source: input.source.to_string(),
        model: input.model.to_string(),
        votes_up: 0,
        votes_down: 0,
        uses: 0,
        status: input.status.to_string(),
        created_at: now_unix(),
        task_image: clean_task_image.to_string(),
    }
}

/// Однократная миграция старой базы `answers.jsonl` в SQLite.
fn migrate_jsonl(conn: &Connection, data_dir: &Path) -> Result<(), AppError> {
    let count: i64 = conn.query_row("SELECT COUNT(*) FROM answers", [], |row| row.get(0))?;
    if count > 0 {
        return Ok(());
    }

    let path = data_dir.join("answers.jsonl");
    let file = match File::open(&path) {
        Ok(file) => file,
        Err(_) => return Ok(()),
    };

    let mut latest: BTreeMap<u64, Answer> = BTreeMap::new();
    for line in BufReader::new(file).lines().map_while(Result::ok) {
        let line = line.trim_start_matches('\u{feff}').trim();
        if line.is_empty() {
            continue;
        }
        if let Ok(answer) = serde_json::from_str::<Answer>(line) {
            latest.insert(answer.id, answer);
        }
    }

    let total = latest.len();
    for mut answer in latest.into_values() {
        if answer.question_norm.is_empty() {
            answer.question_norm = matcher::normalize(&answer.question);
        }
        let (clean_indexes, first_index) = sanitize_indexes(
            &answer.answer_indexes,
            answer.options.len(),
            answer.answer_index,
        );
        answer.answer_indexes = clean_indexes;
        answer.answer_index = first_index;
        insert_answer(conn, &answer)?;
    }
    if total > 0 {
        println!("[store] перенесено {total} ответов из answers.jsonl в SQLite");
    }
    Ok(())
}

pub fn now_unix() -> u64 {
    SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map(|duration| duration.as_secs())
        .unwrap_or(0)
}

#[cfg(test)]
mod tests {
    use super::*;

    fn temp_dir(tag: &str) -> PathBuf {
        let nanos = SystemTime::now()
            .duration_since(UNIX_EPOCH)
            .unwrap()
            .as_nanos();
        let dir = std::env::temp_dir().join(format!("cdz-test-{tag}-{nanos}"));
        fs::create_dir_all(&dir).unwrap();
        dir
    }

    fn sample_with_status(
        store: &Store,
        question: &str,
        answer: &str,
        fingerprint: Option<String>,
        status: &str,
    ) -> Answer {
        store
            .save(NewAnswer {
                fingerprint,
                question,
                subject: "Русский язык",
                options: &["да".to_string(), "нет".to_string()],
                answer,
                answer_index: 0,
                answer_indexes: &[0],
                explanation: "потому что",
                confidence: 0.9,
                source: "ai",
                model: "test",
                status,
                task_image: "",
            })
            .unwrap()
    }

    #[test]
    fn saves_and_reloads_from_sqlite() {
        let dir = temp_dir("reload");
        let saved = {
            let store = Store::load(&dir).unwrap();
            sample_with_status(&store, "Сколько будет два плюс два", "4", None, "verified")
        };

        let store = Store::load(&dir).unwrap();
        assert_eq!(store.len(), 1);
        let found = store.find_by_id(saved.id).expect("ответ должен сохраниться");
        assert_eq!(found.answer, "4");
        assert_eq!(found.options, vec!["да", "нет"]);
        assert_eq!(found.answer_indexes, vec![0]);

        let (matched, score) = store
            .best_match("Сколько будет два плюс два?", 0.8)
            .expect("точное совпадение");
        assert_eq!(matched.answer, "4");
        assert!(score > 0.99);

        fs::remove_dir_all(&dir).ok();
    }

    #[test]
    fn migrates_legacy_db_without_answer_indexes_column() {
        let dir = temp_dir("legacy-alter");
        let db_path = dir.join("answers.db");
        {
            let conn = Connection::open(&db_path).unwrap();
            conn.execute_batch(
                "CREATE TABLE answers (
                    id INTEGER PRIMARY KEY AUTOINCREMENT,
                    fingerprint TEXT,
                    question TEXT NOT NULL,
                    question_norm TEXT NOT NULL,
                    subject TEXT NOT NULL DEFAULT '',
                    options TEXT NOT NULL DEFAULT '[]',
                    answer TEXT NOT NULL,
                    answer_index INTEGER NOT NULL DEFAULT -1,
                    explanation TEXT NOT NULL DEFAULT '',
                    confidence REAL NOT NULL DEFAULT 0.6,
                    source TEXT NOT NULL DEFAULT '',
                    model TEXT NOT NULL DEFAULT '',
                    votes_up INTEGER NOT NULL DEFAULT 0,
                    votes_down INTEGER NOT NULL DEFAULT 0,
                    uses INTEGER NOT NULL DEFAULT 0,
                    status TEXT NOT NULL DEFAULT 'active',
                    created_at INTEGER NOT NULL DEFAULT 0
                );
                INSERT INTO answers (id, question, question_norm, options, answer, answer_index, status)
                VALUES (1, '2+2?', '2 2', '[\"3\",\"4\"]', '4', 1, 'active');",
            )
            .unwrap();
        }

        let store = Store::load(&dir).unwrap();
        let row = store.find_by_id(1).unwrap();
        assert_eq!(row.answer_indexes, vec![1]);

        fs::remove_dir_all(&dir).ok();
    }

    #[test]
    fn pending_answer_not_in_cache_until_confirmed() {
        let dir = temp_dir("pending-confirm");
        let store = Store::load(&dir).unwrap();

        let pending = sample_with_status(
            &store,
            "Чему равна сумма углов треугольника?",
            "180 градусов",
            Some("img-fp-1".to_string()),
            "pending",
        );
        assert_eq!(pending.status, "pending");
        assert!(store.find_by_fingerprint("img-fp-1").is_none());
        assert!(store
            .best_match("Чему равна сумма углов треугольника?", 0.8)
            .is_none());

        let verified = store.vote(pending.id, true).unwrap();
        assert_eq!(verified.status, "verified");
        assert!(verified.is_cached());
        assert!(store.find_by_fingerprint("img-fp-1").is_some());
        assert!(store
            .best_match("Чему равна сумма углов треугольника?", 0.8)
            .is_some());

        let reloaded = Store::load(&dir).unwrap();
        assert!(reloaded.find_by_fingerprint("img-fp-1").is_some());
        assert!(reloaded
            .best_match("Чему равна сумма углов треугольника?", 0.8)
            .is_some());

        fs::remove_dir_all(&dir).ok();
    }

    #[test]
    fn search_filters_by_query_and_subject_and_ignores_pending() {
        let dir = temp_dir("search");
        let store = Store::load(&dir).unwrap();
        store
            .save(NewAnswer {
                fingerprint: None,
                question: "Решите квадратное уравнение x^2 = 9",
                subject: "Алгебра",
                options: &[],
                answer: "3 и -3",
                answer_index: -1,
                answer_indexes: &[],
                explanation: "",
                confidence: 0.9,
                source: "ai",
                model: "test",
                status: "verified",
                task_image: "",
            })
            .unwrap();
        store
            .save(NewAnswer {
                fingerprint: None,
                question: "Правописание Н и НН в причастиях",
                subject: "Русский язык",
                options: &[],
                answer: "НН",
                answer_index: -1,
                answer_indexes: &[],
                explanation: "",
                confidence: 0.9,
                source: "ai",
                model: "test",
                status: "verified",
                task_image: "",
            })
            .unwrap();
        store
            .save(NewAnswer {
                fingerprint: None,
                question: "Уравнение скрытое пока pending",
                subject: "Алгебра",
                options: &[],
                answer: "0",
                answer_index: -1,
                answer_indexes: &[],
                explanation: "",
                confidence: 0.9,
                source: "ai",
                model: "test",
                status: "pending",
                task_image: "",
            })
            .unwrap();

        let res = store.search("уравнен", Some("Алгебра"), 10);
        assert_eq!(res.len(), 1);
        assert_eq!(res[0].answer, "3 и -3");

        let subj = store.subjects();
        assert_eq!(subj.len(), 2);

        fs::remove_dir_all(&dir).ok();
    }

    #[test]
    fn correct_promotes_pending_and_creates_suggestion_for_verified() {
        let dir = temp_dir("correct");
        let store = Store::load(&dir).unwrap();

        let pending = sample_with_status(
            &store,
            "Выберите чётные числа",
            "неверно",
            None,
            "pending",
        );
        let c1 = store
            .correct(pending.id, "нет", vec![1], Some("исправлено учеником"))
            .unwrap();
        assert!(c1.saved_to_db);
        assert!(!c1.created_suggestion);
        assert_eq!(c1.answer.status, "verified");
        assert_eq!(c1.answer.answer_indexes, vec![1]);

        let c2 = store
            .correct(pending.id, "другой ответ", vec![0], None)
            .unwrap();
        assert!(!c2.saved_to_db);
        assert!(c2.created_suggestion);
        assert_eq!(c2.answer.status, "pending");
        assert_eq!(store.find_by_id(pending.id).unwrap().answer, "нет");

        fs::remove_dir_all(&dir).ok();
    }

    #[test]
    fn admin_update_and_delete_rebuild_indexes() {
        let dir = temp_dir("admin-ops");
        let store = Store::load(&dir).unwrap();
        let row = sample_with_status(&store, "Старая формулировка вопроса", "1", None, "pending");

        let updated = store
            .admin_update(
                row.id,
                AdminPatch {
                    question: Some("Новая формулировка задания".to_string()),
                    subject: Some("Физика".to_string()),
                    options: None,
                    answer: Some("нет".to_string()),
                    answer_indexes: Some(vec![1]),
                    explanation: None,
                    status: Some("verified".to_string()),
                },
            )
            .unwrap()
            .unwrap();
        assert_eq!(updated.status, "verified");
        assert!(store.best_match("Новая формулировка задания", 0.8).is_some());

        assert!(store.delete(row.id).unwrap());
        assert!(store.find_by_id(row.id).is_none());
        assert!(store.best_match("Новая формулировка задания", 0.8).is_none());

        fs::remove_dir_all(&dir).ok();
    }

    #[test]
    fn rejecting_pending_answer_keeps_it_out_of_cache() {
        let dir = temp_dir("pending-reject");
        let store = Store::load(&dir).unwrap();

        let pending = sample_with_status(
            &store,
            "Вычислите 12 умножить на 12",
            "140",
            Some("img-fp-bad".to_string()),
            "pending",
        );
        let rejected = store.vote(pending.id, false).unwrap();
        assert_eq!(rejected.status, "rejected");
        assert!(!rejected.is_cached());
        assert!(store.find_by_fingerprint("img-fp-bad").is_none());
        assert!(store
            .best_match("Вычислите 12 умножить на 12", 0.8)
            .is_none());

        fs::remove_dir_all(&dir).ok();
    }

    #[test]
    fn fingerprint_is_linked_to_existing_verified_question() {
        let dir = temp_dir("fingerprint");
        let store = Store::load(&dir).unwrap();
        let first = sample_with_status(
            &store,
            "Определите падеж существительного в предложении",
            "винительный",
            None,
            "verified",
        );
        store.link_fingerprint(first.id, "abc123".to_string());
        assert!(store.find_by_fingerprint("abc123").is_some());

        fs::remove_dir_all(&dir).ok();
    }

    #[test]
    fn downvotes_flag_verified_answer() {
        let dir = temp_dir("votes");
        let store = Store::load(&dir).unwrap();
        let answer = sample_with_status(
            &store,
            "Какой газ преобладает в атмосфере Земли",
            "Азот",
            Some("fp-gas".to_string()),
            "verified",
        );

        store.vote(answer.id, false).unwrap();
        assert!(store.find_by_fingerprint("fp-gas").is_some());

        store.vote(answer.id, false).unwrap();
        let flagged = store.find_by_id(answer.id).unwrap();
        assert_eq!(flagged.status, "flagged");
        assert!(store.find_by_fingerprint("fp-gas").is_none());
        assert!(store
            .best_match("Какой газ преобладает в атмосфере Земли", 0.8)
            .is_none());

        fs::remove_dir_all(&dir).ok();
    }

    #[test]
    fn fuzzy_match_uses_trigram_index() {
        let dir = temp_dir("fuzzy");
        let store = Store::load(&dir).unwrap();
        sample_with_status(
            &store,
            "Укажите правильное объяснение постановки запятой или её отсутствия перед союзом И",
            "Сложное предложение",
            None,
            "verified",
        );
        sample_with_status(
            &store,
            "Какой газ преобладает в атмосфере Земли",
            "Азот",
            None,
            "verified",
        );

        let (found, score) = store
            .best_match(
                "Укажите правильное объяснение постановки запятой или её отсутствия перед союзом И в предложении",
                0.82,
            )
            .expect("похожая формулировка должна найтись");
        assert_eq!(found.answer, "Сложное предложение");
        assert!(score > 0.82, "score = {score}");

        fs::remove_dir_all(&dir).ok();
    }

    #[test]
    fn migrates_old_jsonl_database() {
        let dir = temp_dir("migrate");
        let answer = Answer {
            id: 7,
            fingerprint: None,
            question: "Сколько будет два плюс два".to_string(),
            question_norm: matcher::normalize("Сколько будет два плюс два"),
            subject: "Математика".to_string(),
            options: vec!["3".to_string(), "4".to_string()],
            answer: "4".to_string(),
            answer_index: 1,
            answer_indexes: vec![1],
            explanation: "два и два — четыре".to_string(),
            confidence: 0.95,
            source: "ai".to_string(),
            model: "old".to_string(),
            votes_up: 0,
            votes_down: 0,
            uses: 0,
            status: "active".to_string(),
            created_at: 123,
            task_image: String::new(),
        };
        let jsonl = format!("\u{feff}{}\n", serde_json::to_string(&answer).unwrap());
        fs::write(dir.join("answers.jsonl"), jsonl).unwrap();

        let store = Store::load(&dir).unwrap();
        assert_eq!(store.len(), 1);
        assert_eq!(store.find_by_id(7).unwrap().answer, "4");

        let store = Store::load(&dir).unwrap();
        assert_eq!(store.len(), 1);

        fs::remove_dir_all(&dir).ok();
    }

    #[test]
    fn shared_sheet_requires_write_key_and_deletes_cleanly() {
        let dir = temp_dir("sheet");
        let store = Store::load(&dir).unwrap();

        let item = SheetItem {
            task_num: Some(1),
            subject: "Биология".to_string(),
            question: "Что такое клетка?".to_string(),
            options: vec!["Единица жизни".to_string()],
            answer: "Единица жизни".to_string(),
            answer_indexes: vec![0],
            explanation: "Базовая единица строения.".to_string(),
            cached: false,
            task_image: String::new(),
        };

        let (sheet, write_key) = store
            .create_or_update_sheet(None, None, "Тест №1", "МЭШ", vec![item.clone()], 3600)
            .unwrap();
        let write_key = write_key.expect("initial creation returns write_key");
        assert!(is_valid_token_id(&sheet.code));
        assert!(store.find_sheet(&sheet.code).is_some());

        // Wrong key must be rejected with 403
        let err = store
            .create_or_update_sheet(
                Some(&sheet.code),
                Some("wrong-key"),
                "Взлом",
                "МЭШ",
                vec![item.clone()],
                3600,
            )
            .unwrap_err();
        assert_eq!(err.status, 403);

        // Right key updates without issuing a new write_key
        let (updated, second_key) = store
            .create_or_update_sheet(
                Some(&sheet.code),
                Some(&write_key),
                "Тест №1 (обновлён)",
                "МЭШ",
                vec![item],
                3600,
            )
            .unwrap();
        assert!(second_key.is_none());
        assert_eq!(updated.title, "Тест №1 (обновлён)");

        // Delete rejects wrong key, succeeds with right key
        assert!(store.delete_sheet(&sheet.code, "wrong").is_err());
        assert!(store.delete_sheet(&sheet.code, &write_key).unwrap());
        assert!(store.find_sheet(&sheet.code).is_none());

        fs::remove_dir_all(&dir).ok();
    }

    #[test]
    fn tg_session_stores_only_hash_and_replaces_old() {
        let dir = temp_dir("tgsess");
        let store = Store::load(&dir).unwrap();

        let secret1 = store.generate_token(32).unwrap();
        let hash1 = sha256_hex(&secret1);
        store.save_tg_session(&hash1, 1001, "student1").unwrap();

        let found = store.find_tg_session_by_hash(&hash1).unwrap();
        assert_eq!(found.chat_id, 1001);
        assert_eq!(found.tg_username, "student1");
        // Raw secret must never match hash lookup
        assert!(store.find_tg_session_by_hash(&secret1).is_none());

        // Linking again for same chat_id replaces previous session hash
        let secret2 = store.generate_token(32).unwrap();
        let hash2 = sha256_hex(&secret2);
        store.save_tg_session(&hash2, 1001, "student1").unwrap();
        assert!(store.find_tg_session_by_hash(&hash1).is_none());

        store.touch_tg_session(&hash2, Some("sheet_code_12345"));
        let by_chat = store.find_tg_session_by_chat(1001).unwrap();
        assert_eq!(by_chat.last_sheet_code, "sheet_code_12345");

        assert!(store.delete_tg_session_by_chat(1001).unwrap());
        assert!(store.find_tg_session_by_hash(&hash2).is_none());

        fs::remove_dir_all(&dir).ok();
    }

    #[test]
    fn generate_token_is_unique_and_url_safe() {
        let dir = temp_dir("tok");
        let store = Store::load(&dir).unwrap();

        let t1 = store.generate_token(24).unwrap();
        let t2 = store.generate_token(24).unwrap();
        assert_ne!(t1, t2);
        assert!(is_valid_token_id(&t1));
        assert!(is_valid_token_id(&t2));

        fs::remove_dir_all(&dir).ok();
    }

    fn sample_jpeg_data_url() -> String {
        let mut raw = vec![0xFF, 0xD8, 0xFF, 0xE0, 0x00, 0x10, b'J', b'F', b'I', b'F'];
        raw.extend_from_slice(&[0x01; 54]);
        format!(
            "data:image/jpeg;base64,{}",
            base64::engine::general_purpose::STANDARD.encode(raw)
        )
    }

    #[test]
    fn sanitize_task_image_accepts_valid_jpeg_and_rejects_svg_or_bad_bytes() {
        let valid = sample_jpeg_data_url();
        assert_eq!(sanitize_task_image(&valid), valid);
        assert!(sanitize_task_image("data:image/svg+xml;base64,PHN2Zz48L3N2Zz4=").is_empty());
        assert!(sanitize_task_image("https://evil.example/a.jpg").is_empty());
        assert!(sanitize_task_image("data:image/jpeg;base64,AAAA").is_empty());
        let bad_magic = format!(
            "data:image/jpeg;base64,{}",
            base64::engine::general_purpose::STANDARD.encode([0x41u8; 64])
        );
        assert!(sanitize_task_image(&bad_magic).is_empty());
    }

    #[test]
    fn migrates_legacy_db_without_task_image_column() {
        let dir = temp_dir("legacy-task-img");
        let db_path = dir.join("answers.db");
        {
            let conn = Connection::open(&db_path).unwrap();
            conn.execute_batch(
                "CREATE TABLE answers (
                    id INTEGER PRIMARY KEY AUTOINCREMENT,
                    fingerprint TEXT,
                    question TEXT NOT NULL,
                    question_norm TEXT NOT NULL,
                    subject TEXT NOT NULL DEFAULT '',
                    options TEXT NOT NULL DEFAULT '[]',
                    answer TEXT NOT NULL,
                    answer_index INTEGER NOT NULL DEFAULT -1,
                    answer_indexes TEXT NOT NULL DEFAULT '[]',
                    explanation TEXT NOT NULL DEFAULT '',
                    confidence REAL NOT NULL DEFAULT 0.6,
                    source TEXT NOT NULL DEFAULT '',
                    model TEXT NOT NULL DEFAULT '',
                    votes_up INTEGER NOT NULL DEFAULT 0,
                    votes_down INTEGER NOT NULL DEFAULT 0,
                    uses INTEGER NOT NULL DEFAULT 0,
                    status TEXT NOT NULL DEFAULT 'active',
                    created_at INTEGER NOT NULL DEFAULT 0
                );
                INSERT INTO answers (id, question, question_norm, options, answer, answer_index, status)
                VALUES (1, '2+2?', '2 2', '[\"3\",\"4\"]', '4', 1, 'active');",
            )
            .unwrap();
        }

        let store = Store::load(&dir).unwrap();
        let row = store.find_by_id(1).unwrap();
        assert_eq!(row.task_image, "");

        let img = sample_jpeg_data_url();
        let attached = store.attach_task_image(1, &img).unwrap();
        assert_eq!(attached, img);

        let reloaded = Store::load(&dir).unwrap();
        assert_eq!(reloaded.find_by_id(1).unwrap().task_image, img);

        fs::remove_dir_all(&dir).ok();
    }

    #[test]
    fn saves_reloads_and_backfills_task_image() {
        let dir = temp_dir("task-img-save");
        let img = sample_jpeg_data_url();

        let saved = {
            let store = Store::load(&dir).unwrap();
            store
                .save(NewAnswer {
                    fingerprint: None,
                    question: "Решите линейное неравенство 10a + 9 > 7a + 4",
                    subject: "Алгебра",
                    options: &[],
                    answer: "a > -5/3",
                    answer_index: -1,
                    answer_indexes: &[],
                    explanation: "3a > -5",
                    confidence: 0.95,
                    source: "ai",
                    model: "deepseek",
                    status: "verified",
                    task_image: "",
                })
                .unwrap()
        };
        assert!(saved.task_image.is_empty());

        let store = Store::load(&dir).unwrap();
        let backfilled = store
            .save(NewAnswer {
                fingerprint: Some("fp-1".to_string()),
                question: "Решите линейное неравенство $10a+9>7a+4$",
                subject: "Алгебра",
                options: &[],
                answer: "ignored",
                answer_index: -1,
                answer_indexes: &[],
                explanation: "",
                confidence: 0.95,
                source: "ai",
                model: "deepseek",
                status: "verified",
                task_image: &img,
            })
            .unwrap();
        assert_eq!(backfilled.id, saved.id);
        assert_eq!(backfilled.task_image, img);

        let reloaded = Store::load(&dir).unwrap();
        assert_eq!(reloaded.find_by_id(saved.id).unwrap().task_image, img);

        fs::remove_dir_all(&dir).ok();
    }

    #[test]
    fn math_best_match_hits_same_inequality_across_formats_and_rejects_changed_number_or_sign() {
        let dir = temp_dir("math-match");
        let store = Store::load(&dir).unwrap();
        let dom_q = "Задание №0 76680 DIF: 2 GRP: 1 Решите неравенство: $\\displaystyle 10a+9&gt;7a+4$ Решите неравенство: $\\displaystyle 31b+14&gt;47b+9$ $\\displaystyle a$ [Пропуск 1: > | <] [Поле 1] $\\displaystyle b$ [Пропуск 2: > | <] [Поле 2]\n\nВыпадающие списки:\nПропуск 1: > | <\nПропуск 2: > | <";
        store
            .save(NewAnswer {
                fingerprint: None,
                question: dom_q,
                subject: "Математика",
                options: &[],
                answer: "Пропуск 1: >; Поле 1: -5/3; Пропуск 2: <; Поле 2: 5/16",
                answer_index: -1,
                answer_indexes: &[],
                explanation: "ok",
                confidence: 0.99,
                source: "ai",
                model: "deepseek",
                status: "verified",
                task_image: "",
            })
            .unwrap();

        let ocr_q = "Решите неравенство: 10a + 9 > 7a + 4\nРешите неравенство: 31b + 14 > 47b + 9";
        let (hit, score) = store
            .best_match(ocr_q, 0.88)
            .expect("exact mathematical equivalent must hit cache");
        assert!(score >= 0.88, "score={score}");
        assert!(hit.answer.contains("5/16"));

        let diff_num = "Решите неравенство: 10a + 9 > 7a + 5\nРешите неравенство: 31b + 14 > 47b + 9";
        assert!(store.best_match(diff_num, 0.75).is_none());

        let diff_sign = "Решите неравенство: 10a + 9 < 7a + 4\nРешите неравенство: 31b + 14 > 47b + 9";
        assert!(store.best_match(diff_sign, 0.75).is_none());

        fs::remove_dir_all(&dir).ok();
    }
}
