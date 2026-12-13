use std::collections::HashMap;
use std::sync::atomic::{AtomicU64, Ordering};
use std::sync::{Arc, Mutex};
use std::time::{Duration, Instant, SystemTime, UNIX_EPOCH};

use serde_json::{json, Value};
use sha2::{Digest, Sha256};

use crate::config::{Config, RouteConfig};
use crate::error::AppError;
use crate::matcher;

static RQUID_SEQ: AtomicU64 = AtomicU64::new(1);

fn next_rquid() -> String {
    let nanos = SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map(|d| d.as_nanos())
        .unwrap_or(0);
    let seq = RQUID_SEQ.fetch_add(1, Ordering::Relaxed);
    let mut hasher = Sha256::new();
    hasher.update(nanos.to_le_bytes());
    hasher.update(seq.to_le_bytes());
    hasher.update(std::process::id().to_le_bytes());
    let mut b: [u8; 16] = hasher.finalize()[..16].try_into().unwrap_or([0u8; 16]);
    b[6] = (b[6] & 0x0f) | 0x40;
    b[8] = (b[8] & 0x3f) | 0x80;
    format!(
        "{:02x}{:02x}{:02x}{:02x}-{:02x}{:02x}-{:02x}{:02x}-{:02x}{:02x}-{:02x}{:02x}{:02x}{:02x}{:02x}{:02x}",
        b[0], b[1], b[2], b[3], b[4], b[5], b[6], b[7],
        b[8], b[9], b[10], b[11], b[12], b[13], b[14], b[15]
    )
}

#[derive(Clone)]
pub struct Ai {
    client: reqwest::Client,
    vision: Vec<RouteConfig>,
    solve: Vec<RouteConfig>,
    retry: Vec<RouteConfig>,
    tesseract_cmd: String,
    tesseract_lang: String,
    gigachat_oauth_url: String,
    gigachat_scope: String,
    gigachat_token: Arc<tokio::sync::Mutex<Option<(String, u64)>>>,
    /// Временная блокировка проблемных моделей/провайдеров: ключ → до какого момента пропускать.
    down: Arc<Mutex<HashMap<String, Instant>>>,
    cooldown: Duration,
}

#[derive(Debug, Clone)]
pub struct Task {
    pub subject: String,
    pub question: String,
    pub options: Vec<String>,
}

#[derive(Debug, Clone)]
pub struct Solution {
    pub answer: String,
    pub answer_index: i32,
    pub answer_indexes: Vec<usize>,
    pub explanation: String,
    pub confidence: f64,
    pub model: String,
}

#[derive(Debug, Clone)]
pub struct VisionResult {
    pub task: Task,
    pub solution: Solution,
}

const VISION_SOLVE_PROMPT: &str = r#"Ты модуль распознавания и решения школьных заданий (МЭШ, ЦДЗ, ЯКласс).
Прочитай задание на скриншоте, тщательно реши его и верни СТРОГО валидный JSON без пояснений вокруг:
{
  "detected": true,
  "subject": "предмет, например: Алгебра",
  "question": "полный текст условия без номеров вариантов и кнопок интерфейса",
  "options": ["вариант 1", "вариант 2"],
  "answer": "точный текст правильного ответа",
  "answer_index": 0,
  "answer_indexes": [0],
  "explanation": "краткое и понятное объяснение на русском, 2-4 предложения",
  "confidence": 0.95
}
Правила:
- Перепиши условие точно, сохраняя знаки (+, -, *, /, =, степени, дроби, отрицания «не»), НО не включай в question служебный мусор вроде «АВ», «Артемьев», «Ученик», «Отображение медиа», «Вы не сохранили ответ» и технический блок «Выпадающие списки: ...».
- В options перечисли варианты ответа в порядке с картинки; если вариантов нет (ввод числа/текста или таблица соответствий), верни [].
- В answer_indexes укажи ВСЕ индексы верных вариантов (с 0): например [0, 2] если нужно выбрать несколько, [1] если один, [] если вариантов нет. answer_index — первый индекс или -1.
- Если задание с выбором нескольких вариантов, в answer перечисли тексты всех верных вариантов через «; ».
- Если это задание на соответствие или распределение по группам («Установите соответствие», «Распределите по группам», «Соотнесите», «Сопоставьте»): в options ОБЯЗАТЕЛЬНО верни [], answer_index: -1, answer_indexes: [], а в answer запиши ВСЕ элементы с картинки через «; » строго в формате «Элемент → Группа; Элемент 2 → Группа».
- Если это задание на порядок/последовательность («Установите правильную последовательность», «Расположите в порядке…», «Расставьте по порядку»): в options ОБЯЗАТЕЛЬНО верни [], answer_index: -1, answer_indexes: [], а в answer запиши все шаги по порядку в виде «Шаг 1: ...; Шаг 2: ...; Шаг 3: ...».
- Если в тексте есть выпадающие списки с пропусками вида [Пропуск 1: вариант А | вариант Б], выбери и скопируй БУКВАЛЬНО ОДИН ТОЧНЫЙ вариант из предложенных для каждого пропуска (никогда не заменяй его синонимом и не сокращай). Если в каком-то пропуске варианты не перечислены, подбери точное по смыслу слово. Запиши answer строго в виде «Пропуск 1: вариант А; Пропуск 2: вариант Г», а в options и answer_indexes верни [].
- Если в задании или на картинке есть поля для ввода значений [Поле 1], [Поле 2] (в том числе рядом с выпадающими списками, например знак неравенства < / > и пустая клетка для числа или дроби рядом), ОБЯЗАТЕЛЬНО запиши в answer ВСЕ пропуски и ВСЕ поля по порядку: «Пропуск 1: >; Поле 1: $-\frac{5}{3}$; Пропуск 2: <; Поле 2: $\frac{5}{16}$» (или «Поле 1: ...; Поле 2: ...», если списков нет). Никогда не ограничивайся только знаками — обязательно укажи само число, дробь или выражение для каждого поля!
- Не включай в question отладочные коды вроде «76680 DIF: 2 GRP: 1» и технические строки «Поля для ввода ответа: ...».
- Если в сообщении ученика передан текст/варианты со страницы (hint), используй их как точный текстовый источник и сопоставляй с картинками/схемами на скриншоте.
- В математике, физике и химии формулы оформляй в чистом LaTeX через $...$ (например: $\frac{3}{4}$, $x^2 - 4 = 0$, $\sqrt{25} = 5$), а обычный русский текст оставляй без $. Внутри JSON обязательно удваивай обратный слэш (\\frac, \\sqrt, \\cdot).
- Сначала мысленно проверь вычисления или правило русского языка, затем запиши ответ.
- Если на картинке нет школьного задания (мем, рабочий стол, переписка), верни {"detected": false}."#;

fn solve_prompt(question: &str, options: &[String], subject: &str, wrong_answer: Option<&str>) -> String {
    let mut prompt = String::from(
        r#"Ты опытный школьный учитель-эксперт. Реши задание точно и верни СТРОГО валидный JSON:
{
  "subject": "предмет",
  "answer": "текст правильного ответа",
  "answer_index": 0,
  "answer_indexes": [0],
  "explanation": "краткое объяснение на русском, 2-4 предложения",
  "confidence": 0.95
}
Правила:
- Если даны варианты ответа, в answer_indexes укажи ВСЕ верные индексы (с 0): [0, 2] для множественного выбора, [1] для одного ответа, [] если среди вариантов нет верного. answer_index — первый индекс или -1.
- Если верных вариантов несколько, перечисли их тексты в answer через «; ».
- Если это задание на соответствие или распределение по группам («Установите соответствие», «Распределите по группам», «Соотнесите», «Сопоставьте»): answer_index: -1, answer_indexes: [], а answer запиши для ВСЕХ элементов через «; » строго в формате «Элемент → Группа».
- Если это задание на последовательность («последовательность», «расположите в порядке…», «расставьте по порядку»): answer_index: -1, answer_indexes: [], а answer запиши по порядку в виде «Шаг 1: ...; Шаг 2: ...; Шаг 3: ...».
- Если в задании есть выпадающие списки с пропусками вида [Пропуск 1: вариант А | вариант Б], выбери и скопируй БУКВАЛЬНО ОДИН ТОЧНЫЙ вариант из перечисленных в этом пропуске (не придумывай синонимы и не укорачивай фразу). Запиши answer по порядку строго в виде «Пропуск 1: вариант А; Пропуск 2: вариант Г», а answer_indexes оставь [].
- Если в задании есть поля для ввода [Поле 1], [Поле 2] (в том числе рядом с выпадающими списками, например знак < / > и число/дробь рядом), ОБЯЗАТЕЛЬНО укажи в answer и каждый пропуск, и каждое поле по порядку: «Пропуск 1: >; Поле 1: $-\frac{5}{3}$; Пропуск 2: <; Поле 2: $\frac{5}{16}$» (или «Поле 1: ...; Поле 2: ...», если списков нет). Никогда не ограничивайся одними знаками без чисел!
- В математике, физике и химии формулы и дроби пиши в LaTeX через $...$ (например: $\frac{3}{4}$, $x^2 - 4 = 0$), остальной текст — обычным русским языком. Внутри JSON обязательно удваивай обратный слэш (\\frac, \\sqrt, \\cdot).
- explanation — почему именно так, простыми словами для школьника.
- confidence — уверенность от 0 до 1. Если условие неполное или двусмысленное, ставь ниже 0.6.
- Не выдумывай условий, которых нет в задании.

"#,
    );
    if let Some(wrong) = wrong_answer {
        let wrong = wrong.trim();
        if !wrong.is_empty() {
            prompt.push_str(&format!(
                "ВАЖНО: пользователь отметил, что предыдущий ответ «{wrong}» НЕВЕРНЫЙ. Перепроверь условие, знаки и рассуждение с нуля и найди действительно правильный ответ.\n\n"
            ));
        }
    }
    if !subject.is_empty() {
        prompt.push_str(&format!("Предмет: {subject}\n"));
    }
    prompt.push_str("Задание:\n");
    prompt.push_str(question);
    if !options.is_empty() {
        prompt.push_str("\n\nВарианты ответа (нумерация с 0):\n");
        for (index, option) in options.iter().enumerate() {
            prompt.push_str(&format!("{index}. {option}\n"));
        }
    }
    prompt
}

impl Ai {
    pub fn new(config: &Config) -> Self {
        let client = reqwest::Client::builder()
            .connect_timeout(Duration::from_secs(5))
            .timeout(Duration::from_secs(config.ai_timeout_secs.max(10)))
            .pool_max_idle_per_host(8)
            .build()
            .unwrap_or_default();

        Self {
            client,
            vision: config.vision_routes.clone(),
            solve: config.solve_routes.clone(),
            retry: config.retry_routes.clone(),
            tesseract_cmd: config.tesseract_cmd.clone(),
            tesseract_lang: config.tesseract_lang.clone(),
            gigachat_oauth_url: config.gigachat_oauth_url.clone(),
            gigachat_scope: config.gigachat_scope.clone(),
            gigachat_token: Arc::new(tokio::sync::Mutex::new(None)),
            down: Arc::new(Mutex::new(HashMap::new())),
            cooldown: Duration::from_secs(config.provider_cooldown_secs.max(15)),
        }
    }

    fn route_key(route: &RouteConfig) -> String {
        format!("{}:{}", route.slot_id, route.model)
    }

    fn provider_key(route: &RouteConfig) -> String {
        format!("slot:{}", route.slot_id)
    }

    fn is_down(&self, route: &RouteConfig) -> bool {
        let now = Instant::now();
        let mut down = self.down.lock().unwrap();
        let p_key = Self::provider_key(route);
        if let Some(until) = down.get(&p_key).copied() {
            if until > now {
                return true;
            }
            down.remove(&p_key);
        }
        let r_key = Self::route_key(route);
        if let Some(until) = down.get(&r_key).copied() {
            if until > now {
                return true;
            }
            down.remove(&r_key);
        }
        false
    }

    fn mark_down(&self, route: &RouteConfig, error: &AppError) {
        let (key, duration) = if matches!(error.code, "ai_auth" | "ai_transport") {
            (Self::provider_key(route), self.cooldown)
        } else if error.code == "ai_rate_limit" {
            (Self::route_key(route), Duration::from_secs(30))
        } else if error.code == "ai_model_unavailable" {
            (Self::route_key(route), Duration::from_secs(600))
        } else if matches!(error.code, "ai_timeout" | "ai_server" | "ai_empty") {
            (Self::route_key(route), self.cooldown)
        } else {
            return;
        };

        let mut down = self.down.lock().unwrap();
        let until = Instant::now() + duration;
        if down.insert(key.clone(), until).is_none() {
            eprintln!(
                "[ai] {key} временно отключён на {} с ({})",
                duration.as_secs(),
                error.code
            );
        }
    }

    fn mark_up(&self, route: &RouteConfig) {
        let mut down = self.down.lock().unwrap();
        down.remove(&Self::provider_key(route));
        down.remove(&Self::route_key(route));
    }

    async fn get_gigachat_token(&self, auth_key: &str) -> Result<String, AppError> {
        let now = SystemTime::now()
            .duration_since(UNIX_EPOCH)
            .map(|d| d.as_secs())
            .unwrap_or(0);

        let mut guard = self.gigachat_token.lock().await;
        if let Some((ref tok, exp)) = *guard {
            if exp > now.saturating_add(90) {
                return Ok(tok.clone());
            }
        }

        let response = self
            .client
            .post(&self.gigachat_oauth_url)
            .header("Content-Type", "application/x-www-form-urlencoded")
            .header("Accept", "application/json")
            .header("RqUID", next_rquid())
            .header("Authorization", format!("Basic {auth_key}"))
            .body(format!("scope={}", self.gigachat_scope))
            .send()
            .await
            .map_err(|err| {
                AppError::new(
                    502,
                    "ai_transport",
                    format!("GigaChat OAuth: {}", err.without_url()),
                )
            })?;

        let status = response.status();
        if !status.is_success() {
            let code = match status.as_u16() {
                401 | 403 => "ai_auth",
                429 => "ai_rate_limit",
                _ => "ai_transport",
            };
            return Err(AppError::new(
                502,
                code,
                format!("GigaChat OAuth HTTP {}", status.as_u16()),
            ));
        }

        let data: Value = response.json().await.map_err(|err| {
            AppError::new(
                502,
                "ai_transport",
                format!("GigaChat OAuth JSON: {}", err.without_url()),
            )
        })?;
        let token = data["access_token"]
            .as_str()
            .map(str::trim)
            .filter(|s| !s.is_empty())
            .ok_or_else(|| AppError::new(502, "ai_auth", "GigaChat: пустой токен"))?
            .to_string();

        let raw_exp = data["expires_at"].as_u64().unwrap_or(0);
        let exp_secs = if raw_exp > 1_000_000_000_000 {
            raw_exp / 1000
        } else if raw_exp > 0 {
            raw_exp
        } else {
            now + 1700
        };
        *guard = Some((token.clone(), exp_secs));
        Ok(token)
    }

    async fn chat_once(
        &self,
        route: &RouteConfig,
        messages: Value,
        max_tokens: u32,
        temperature: f64,
    ) -> Result<Value, AppError> {
        let bearer_token = if route.provider == "gigachat" {
            self.get_gigachat_token(&route.api_key).await?
        } else {
            route.api_key.clone()
        };

        let mut attempt_with_json_mode = route.provider != "gigachat";
        let mut nvidia_disable_thinking =
            route.provider == "nvidia" && route.model.contains("nemotron");
        let mut groq_reasoning_low = route.provider == "groq" && route.model.contains("gpt-oss");
        // 0 = effort "none", 1 = effort "low", 2 = omit reasoning field
        let mut openrouter_reasoning_mode: u8 = if route.provider == "openrouter" {
            if route.model.contains("muse-ember") {
                1
            } else {
                0
            }
        } else {
            2
        };

        for _attempt in 0..4 {
            let effective_max_tokens = if route.model.contains("deepseek") {
                max_tokens.max(4096)
            } else if openrouter_reasoning_mode == 1 {
                max_tokens.max(3072)
            } else {
                max_tokens
            };
            let mut body = json!({
                "model": route.model,
                "messages": messages,
                "temperature": temperature,
                "max_tokens": effective_max_tokens,
            });
            if attempt_with_json_mode {
                body["response_format"] = json!({ "type": "json_object" });
            }
            if nvidia_disable_thinking {
                body["chat_template_kwargs"] = json!({ "enable_thinking": false });
            }
            if groq_reasoning_low {
                body["reasoning_effort"] = json!("medium");
            }
            if route.provider == "openrouter" {
                match openrouter_reasoning_mode {
                    0 => body["reasoning"] = json!({ "effort": "none" }),
                    1 => body["reasoning"] = json!({ "effort": "low" }),
                    _ => {}
                }
            }

            let mut req = self
                .client
                .post(format!("{}/chat/completions", route.base_url))
                .bearer_auth(&bearer_token);
            if route.provider == "openrouter" {
                req = req
                    .header("HTTP-Referer", "https://cdzgive.click")
                    .header("X-Title", "ReshuCDZ");
            }

            let response = req
                .json(&body)
                .send()
                .await
                .map_err(|error| {
                    let clean = error.without_url();
                    if clean.is_timeout() {
                        AppError::new(
                            504,
                            "ai_timeout",
                            "ИИ слишком долго думает. Попробуйте ещё раз.",
                        )
                    } else {
                        AppError::new(
                            502,
                            "ai_transport",
                            format!("Не удалось связаться с ИИ ({}): {clean}", route.slot_id),
                        )
                    }
                })?;

            let status = response.status();
            if !status.is_success() {
                let text = response.text().await.unwrap_or_default();
                if status.as_u16() == 400 {
                    let lower = text.to_lowercase();
                    if lower.contains("reasoning") {
                        if route.provider == "openrouter" && openrouter_reasoning_mode == 0 {
                            openrouter_reasoning_mode = 1;
                            continue;
                        }
                        if route.provider == "openrouter" && openrouter_reasoning_mode == 1 {
                            openrouter_reasoning_mode = 2;
                            continue;
                        }
                        if groq_reasoning_low {
                            groq_reasoning_low = false;
                            continue;
                        }
                    }
                    if lower.contains("chat_template") && nvidia_disable_thinking {
                        nvidia_disable_thinking = false;
                        continue;
                    }
                    if attempt_with_json_mode {
                        attempt_with_json_mode = false;
                        continue;
                    }
                    if route.provider == "openrouter" && openrouter_reasoning_mode < 2 {
                        openrouter_reasoning_mode = 2;
                        continue;
                    }
                }
                let detail: String = text.replace('\n', " ").chars().take(280).collect();
                let code = match status.as_u16() {
                    401 | 403 => "ai_auth",
                    402 | 404 => "ai_model_unavailable",
                    429 => "ai_rate_limit",
                    500..=599 => "ai_server",
                    _ => "ai_model",
                };
                return Err(AppError::new(
                    if status.as_u16() == 429 { 503 } else { 502 },
                    code,
                    format!(
                        "{} ({}) ответил ошибкой {}: {}",
                        route.slot_id,
                        route.model,
                        status.as_u16(),
                        detail
                    ),
                ));
            }

            let data: Value = response
                .json()
                .await
                .map_err(|error| AppError::ai(format!("Некорректный ответ ИИ: {}", error.without_url())))?;

            let content = extract_message_text(&data["choices"][0]["message"]["content"]);
            if content.trim().is_empty() {
                let finish_reason = data["choices"][0]["finish_reason"].as_str().unwrap_or("");
                let has_reasoning = data["choices"][0]["message"]["reasoning"]
                    .as_str()
                    .or_else(|| data["choices"][0]["message"]["reasoning_content"].as_str())
                    .map(|s| !s.trim().is_empty())
                    .unwrap_or(false);
                eprintln!(
                    "[ai] empty content from {} ({}): finish_reason={} has_reasoning={}",
                    route.slot_id, route.model, finish_reason, has_reasoning
                );
                return Err(AppError::new(502, "ai_empty", "ИИ вернул пустой ответ"));
            }

            return parse_json(&content);
        }

        Err(AppError::ai("Не удалось получить ответ ИИ"))
    }

    async fn chat(
        &self,
        routes: &[RouteConfig],
        messages: Value,
        max_tokens: u32,
        temperature: f64,
        kind: &str,
    ) -> Result<(Value, String), AppError> {
        if routes.is_empty() {
            return Err(AppError::new(
                503,
                "no_ai",
                format!("ИИ не настроен: добавьте ключ провайдера в настройки (нужен для {kind})."),
            ));
        }

        let mut last_error: Option<AppError> = None;
        let mut attempted = false;
        for route in routes {
            if self.is_down(route) {
                continue;
            }
            attempted = true;
            match self
                .chat_once(route, messages.clone(), max_tokens, temperature)
                .await
            {
                Ok(data) => {
                    self.mark_up(route);
                    if last_error.is_some() {
                        println!(
                            "[ai] fallback: {kind} решено моделью {}/{}",
                            route.provider, route.model
                        );
                    }
                    return Ok((data, route.model.clone()));
                }
                Err(error) => {
                    eprintln!(
                        "[ai] {kind}: {}/{} не сработала: {error}",
                        route.provider, route.model
                    );
                    self.mark_down(route, &error);
                    last_error = Some(error);
                }
            }
        }

        if !attempted {
            return Err(AppError::new(
                503,
                "ai_cooldown",
                "Все модели временно перегружены. Попробуйте через минуту.",
            ));
        }

        Err(last_error.unwrap_or_else(|| AppError::ai("Все модели недоступны")))
    }

    /// Однопроходное распознавание и решение скриншота (1 запрос к vision-модели).
    pub async fn extract_and_solve(
        &self,
        image: &[u8],
        mime: &str,
        hint: &str,
    ) -> Result<VisionResult, AppError> {
        use base64::Engine as _;
        let encoded = base64::engine::general_purpose::STANDARD.encode(image);
        let image_url = format!("data:{mime};base64,{encoded}");

        let trimmed_hint: String = hint.trim().chars().take(4500).collect();
        let user_text = if trimmed_hint.is_empty() {
            "Распознай и реши задание на скриншоте.".to_string()
        } else {
            format!(
                "Распознай и реши задание. Точный текст и выпадающие списки со страницы (совмести со схемами/картинками на скриншоте):\n{trimmed_hint}"
            )
        };
        let detail = if image.len() > 90_000 { "high" } else { "auto" };

        let messages = json!([
            { "role": "system", "content": VISION_SOLVE_PROMPT },
            {
                "role": "user",
                "content": [
                    { "type": "text", "text": user_text },
                    { "type": "image_url", "image_url": { "url": image_url, "detail": detail } }
                ]
            }
        ]);

        let (data, model) = self
            .chat(&self.vision, messages, 2560, 0.15, "скриншота")
            .await?;

        if data["detected"].as_bool() == Some(false) {
            return Err(AppError::new(
                422,
                "not_detected",
                "На скриншоте не видно школьного задания. Сделайте скриншот так, чтобы поместилось всё условие и варианты ответа.",
            ));
        }

        let question = value_to_text(&data["question"]);
        if question.chars().count() < 6 {
            return Err(AppError::new(
                422,
                "no_text",
                "Не удалось прочитать текст задания. Попробуйте более чёткий скриншот.",
            ));
        }

        let mut options = parse_options(&data["options"]);
        let subject: String = value_to_text(&data["subject"]).chars().take(80).collect();
        let mut solution = build_solution(&data, &options, model)
            .map_err(|_| AppError::ai("ИИ распознал задание, но не вернул ответ."))?;
        if is_structured_non_choice(&question, &solution.answer, &options, &solution.answer_indexes) {
            options.clear();
            solution.answer_indexes.clear();
            solution.answer_index = -1;
        }

        Ok(VisionResult {
            task: Task {
                subject: subject.trim().to_string(),
                question: question.chars().take(6000).collect(),
                options,
            },
            solution,
        })
    }

    /// Резервное локальное распознавание через Tesseract OCR, если vision-модели недоступны.
    pub async fn extract_ocr(&self, image: &[u8], mime: &str) -> Result<Task, AppError> {
        let cmd = self.tesseract_cmd.clone();
        let lang = self.tesseract_lang.clone();
        let bytes = image.to_vec();
        let ext = match mime {
            "image/png" => "png",
            "image/webp" => "webp",
            _ => "jpg",
        };

        let text = tokio::task::spawn_blocking(move || run_tesseract(&cmd, &lang, &bytes, ext))
            .await
            .map_err(AppError::internal)??;

        let (question, options) = matcher::split_question_options(&text);
        if question.chars().count() < 8 {
            return Err(AppError::new(
                422,
                "no_text",
                "OCR не нашёл текст задания на скриншоте.",
            ));
        }

        Ok(Task {
            subject: String::new(),
            question: question.chars().take(4000).collect(),
            options,
        })
    }

    pub async fn solve(
        &self,
        question: &str,
        options: &[String],
        subject: &str,
    ) -> Result<(Solution, String), AppError> {
        self.solve_with_routes(&self.solve, question, options, subject, None)
            .await
    }

    /// Повторное решение задания при жалобе «Неверно», отдавая приоритет другой модели.
    pub async fn solve_retry(
        &self,
        question: &str,
        options: &[String],
        subject: &str,
        wrong_answer: &str,
        exclude_model: &str,
    ) -> Result<(Solution, String), AppError> {
        let mut ordered: Vec<RouteConfig> = Vec::new();
        let mut deferred: Vec<RouteConfig> = Vec::new();

        for route in self.retry.iter().chain(self.solve.iter()) {
            let duplicate = ordered
                .iter()
                .chain(deferred.iter())
                .any(|existing| existing.provider == route.provider && existing.model == route.model);
            if duplicate {
                continue;
            }
            if !exclude_model.is_empty() && route.model == exclude_model {
                deferred.push(route.clone());
            } else {
                ordered.push(route.clone());
            }
        }
        ordered.extend(deferred);

        self.solve_with_routes(&ordered, question, options, subject, Some(wrong_answer))
            .await
    }

    async fn solve_with_routes(
        &self,
        routes: &[RouteConfig],
        question: &str,
        options: &[String],
        subject: &str,
        wrong_answer: Option<&str>,
    ) -> Result<(Solution, String), AppError> {
        let messages = json!([
            {
                "role": "system",
                "content": "Ты решаешь школьные задания и отвечаешь только валидным JSON."
            },
            {
                "role": "user",
                "content": solve_prompt(question, options, subject, wrong_answer)
            }
        ]);

        let kind = if wrong_answer.is_some() {
            "перерешивания"
        } else {
            "решения"
        };
        let (data, model) = self.chat(routes, messages, 2048, 0.15, kind).await?;
        let mut solution = build_solution(&data, options, model)?;
        if is_structured_non_choice(question, &solution.answer, options, &solution.answer_indexes) {
            solution.answer_indexes.clear();
            solution.answer_index = -1;
        }

        let detected_subject: String = if subject.trim().is_empty() {
            value_to_text(&data["subject"]).chars().take(80).collect()
        } else {
            subject.trim().chars().take(80).collect()
        };

        Ok((solution, detected_subject.trim().to_string()))
    }
}

pub fn is_structured_non_choice(
    question: &str,
    answer: &str,
    options: &[String],
    answer_indexes: &[usize],
) -> bool {
    let q_lower = question.to_lowercase().replace('ё', "е");
    let a_lower = answer.to_lowercase().replace('ё', "е");

    if a_lower.contains("пропуск 1:") {
        return true;
    }

    let is_matching_q = [
        "установите соответствие",
        "распределите по группам",
        "распределите по столбцам",
        "соотнесите",
        "сопоставьте",
        "соедините",
    ]
    .iter()
    .any(|kw| q_lower.contains(kw));
    let pair_count = answer
        .split([';', '\n'])
        .filter(|part| {
            let p = part.trim();
            p.contains('→') || p.contains("->") || p.contains(" — ") || p.contains(" - ")
        })
        .count();
    if is_matching_q && (pair_count >= 2 || (options.len() >= 4 && answer_indexes.len() == options.len())) {
        return true;
    }

    let is_sequence_q = [
        "последовательность",
        "в порядке возрастания",
        "в порядке убывания",
        "хронологическом порядке",
        "расставьте по порядку",
        "расположите в правильном порядке",
    ]
    .iter()
    .any(|kw| q_lower.contains(kw));
    if is_sequence_q
        && (a_lower.contains("шаг 1:")
            || answer.contains('→')
            || (options.len() >= 3 && answer_indexes.len() == options.len()))
    {
        return true;
    }

    false
}

fn build_solution(data: &Value, options: &[String], model: String) -> Result<Solution, AppError> {
    let answer = value_to_text(&data["answer"]);
    if answer.is_empty() {
        return Err(AppError::ai("ИИ не смог решить это задание"));
    }

    let raw_index = data["answer_index"]
        .as_i64()
        .or_else(|| {
            data["answer_index"]
                .as_str()
                .and_then(|value| value.trim().parse().ok())
        })
        .unwrap_or(-1) as i32;
    let raw_indexes = parse_raw_indexes(&data["answer_indexes"]);
    let answer_indexes = resolve_answer_indexes(options, &raw_indexes, raw_index, &answer);
    let answer_index = answer_indexes.first().copied().map(|i| i as i32).unwrap_or(-1);

    let confidence = data["confidence"]
        .as_f64()
        .or_else(|| {
            data["confidence"]
                .as_str()
                .and_then(|value| value.trim().parse().ok())
        })
        .unwrap_or(0.8)
        .clamp(0.0, 1.0);

    let explanation: String = value_to_text(&data["explanation"])
        .chars()
        .take(2000)
        .collect();

    Ok(Solution {
        answer: answer.chars().take(2000).collect(),
        answer_index,
        answer_indexes,
        explanation: explanation.trim().to_string(),
        confidence,
        model,
    })
}

fn parse_raw_indexes(value: &Value) -> Vec<i64> {
    value
        .as_array()
        .map(|items| {
            items
                .iter()
                .filter_map(|item| {
                    item.as_i64()
                        .or_else(|| item.as_str().and_then(|s| s.trim().parse::<i64>().ok()))
                })
                .collect()
        })
        .unwrap_or_default()
}

pub fn check_ocr_available(cmd: &str) -> bool {
    std::process::Command::new(cmd)
        .arg("--version")
        .output()
        .map(|output| output.status.success())
        .unwrap_or(false)
}

fn extract_message_text(value: &Value) -> String {
    if let Some(s) = value.as_str() {
        return s.to_string();
    }
    if let Some(items) = value.as_array() {
        return items
            .iter()
            .filter_map(|part| part.get("text").and_then(|text| text.as_str()))
            .collect::<Vec<_>>()
            .join("\n");
    }
    String::new()
}

fn repair_control_latex(raw: &str) -> String {
    let mut s = raw
        .replace("\u{000c}rac", "\\frac")
        .replace("\u{000c}orall", "\\forall")
        .replace("\u{0008}eta", "\\beta")
        .replace("\u{0008}inom", "\\binom")
        .replace("\u{0008}egin", "\\begin")
        .replace("\u{0008}ar", "\\bar")
        .replace("\u{0009}imes", "\\times")
        .replace("\u{0009}frac", "\\tfrac")
        .replace("\u{0009}ext", "\\text")
        .replace("\u{0009}heta", "\\theta")
        .replace("\u{0009}an", "\\tan")
        .replace("\u{000d}ight", "\\right")
        .replace("\u{000d}ho", "\\rho")
        .replace("\u{000d}oot", "\\root");
    s = s.replace('\u{000c}', "").replace('\u{0008}', "");
    s
}

pub fn value_to_text(value: &Value) -> String {
    match value {
        Value::String(s) => repair_control_latex(s).trim().to_string(),
        Value::Number(n) => n.to_string(),
        Value::Bool(b) => if *b { "Да" } else { "Нет" }.to_string(),
        Value::Array(items) => items
            .iter()
            .map(value_to_text)
            .filter(|part| !part.is_empty())
            .collect::<Vec<_>>()
            .join("; "),
        _ => String::new(),
    }
}

fn parse_options(value: &Value) -> Vec<String> {
    value
        .as_array()
        .map(|items| {
            items
                .iter()
                .map(value_to_text)
                .filter(|item| !item.is_empty())
                .take(12)
                .collect::<Vec<_>>()
        })
        .unwrap_or_default()
}

fn match_option_by_text(options: &[String], candidate: &str) -> Option<usize> {
    let norm = matcher::normalize(candidate);
    if norm.is_empty() {
        return None;
    }
    if let Some(index) = options
        .iter()
        .position(|option| matcher::normalize(option) == norm)
    {
        return Some(index);
    }
    let stripped = matcher::normalize(&matcher::strip_option_prefix(candidate));
    if !stripped.is_empty() {
        return options
            .iter()
            .position(|option| matcher::normalize(option) == stripped);
    }
    None
}

pub fn resolve_answer_indexes(
    options: &[String],
    raw_indexes: &[i64],
    raw_index: i32,
    answer: &str,
) -> Vec<usize> {
    if options.is_empty() {
        return Vec::new();
    }

    let mut out: Vec<usize> = raw_indexes
        .iter()
        .filter_map(|&idx| {
            if idx >= 0 && (idx as usize) < options.len() {
                Some(idx as usize)
            } else {
                None
            }
        })
        .collect();
    out.sort_unstable();
    out.dedup();
    if !out.is_empty() {
        return out;
    }

    if raw_index >= 0 && (raw_index as usize) < options.len() {
        return vec![raw_index as usize];
    }

    if let Some(index) = match_option_by_text(options, answer) {
        return vec![index];
    }

    let mut multi: Vec<usize> = answer
        .split([';', '\n', ','])
        .filter_map(|part| match_option_by_text(options, part))
        .collect();
    multi.sort_unstable();
    multi.dedup();
    multi
}

fn looks_like_latex_cmd(tail: &str) -> bool {
    const EXACT_PREFIXES: &[&str] = &[
        "frac", "forall", "fbox", "flat",
        "times", "tfrac", "text", "theta", "tan", "tau", "tilde", "triangle", "therefore",
        "beta", "binom", "begin", "bar", "bmod", "bullet", "boxed", "bigcirc", "bot",
        "right", "rho", "root", "rceil", "rfloor", "rangle",
        "neq", "nabla", "notin", "natural", "nleq", "ngeq",
    ];
    if EXACT_PREFIXES.iter().any(|p| tail.starts_with(p)) {
        return true;
    }
    for short in ["to", "ne", "ni", "nu", "rm", "not"] {
        if let Some(rest) = tail.strip_prefix(short) {
            if !rest.chars().next().is_some_and(|c| c.is_ascii_alphabetic()) {
                return true;
            }
        }
    }
    false
}

/// Удваивает одиночные слэши перед LaTeX-командами внутри JSON-строк (например `\frac`, `\sqrt`, `\cdot`),
/// чтобы `serde_json` не превращал `\f` в символ `\u{000c}` (`♀`) и не падал на `\s`/`\c`.
fn repair_json_latex_escapes(raw: &str) -> String {
    let mut out = String::with_capacity(raw.len() + 16);
    let mut in_string = false;
    let mut idx = 0;

    while idx < raw.len() {
        let ch = raw[idx..].chars().next().unwrap();
        let ch_len = ch.len_utf8();

        if !in_string {
            if ch == '"' {
                in_string = true;
            }
            out.push(ch);
            idx += ch_len;
            continue;
        }

        if ch == '"' {
            in_string = false;
            out.push(ch);
            idx += ch_len;
            continue;
        }

        if ch != '\\' {
            out.push(ch);
            idx += ch_len;
            continue;
        }

        let after_bs = &raw[idx + 1..];
        let Some(next) = after_bs.chars().next() else {
            out.push_str("\\\\");
            break;
        };
        let next_len = next.len_utf8();

        if next == '\\' {
            out.push_str("\\\\");
            idx += 1 + next_len;
        } else if next == '"' || next == '/' {
            out.push('\\');
            out.push(next);
            idx += 1 + next_len;
        } else if next == 'u' {
            let hex_ok = after_bs[next_len..]
                .chars()
                .take(4)
                .filter(|c| c.is_ascii_hexdigit())
                .count()
                == 4;
            if hex_ok {
                out.push_str("\\u");
            } else {
                out.push_str("\\\\u");
            }
            idx += 1 + next_len;
        } else if matches!(next, 'f' | 't' | 'b' | 'r' | 'n') {
            if looks_like_latex_cmd(after_bs) {
                out.push_str("\\\\");
            } else {
                out.push('\\');
            }
            out.push(next);
            idx += 1 + next_len;
        } else {
            out.push_str("\\\\");
            out.push(next);
            idx += 1 + next_len;
        }
    }

    out
}

pub fn parse_json(raw: &str) -> Result<Value, AppError> {
    let mut trimmed = raw.trim();
    if let Some(rest) = trimmed.strip_prefix("```") {
        let rest = rest
            .strip_prefix("json")
            .or_else(|| rest.strip_prefix("JSON"))
            .unwrap_or(rest)
            .trim_start_matches(['\r', '\n']);
        if let Some(end) = rest.rfind("```") {
            trimmed = rest[..end].trim();
        }
    }

    let repaired = repair_json_latex_escapes(trimmed);
    for candidate in [trimmed, repaired.as_str()] {
        if let Ok(value) = serde_json::from_str::<Value>(candidate) {
            if value.is_object() {
                if candidate == trimmed && candidate.contains('\\') {
                    // Если в исходной строке были \f/\t/\b от одиночных LaTeX-команд (\frac -> \x0c), предпочитаем repaired
                    if repaired != trimmed {
                        if let Ok(rep_val) = serde_json::from_str::<Value>(&repaired) {
                            if rep_val.is_object() {
                                return Ok(rep_val);
                            }
                        }
                    }
                }
                return Ok(value);
            }
        }

        if let (Some(start), Some(end)) = (candidate.find('{'), candidate.rfind('}')) {
            if end > start {
                if let Ok(value) = serde_json::from_str::<Value>(&candidate[start..=end]) {
                    if value.is_object() {
                        if candidate == trimmed && repaired != trimmed {
                            if let (Some(rs), Some(re)) = (repaired.find('{'), repaired.rfind('}')) {
                                if re > rs {
                                    if let Ok(rv) = serde_json::from_str::<Value>(&repaired[rs..=re]) {
                                        if rv.is_object() {
                                            return Ok(rv);
                                        }
                                    }
                                }
                            }
                        }
                        return Ok(value);
                    }
                }
            }
        }
    }

    for candidate in [repaired.as_str(), trimmed] {
        for (start, ch) in candidate.char_indices() {
            if ch != '{' {
                continue;
            }
            let mut depth: usize = 0;
            let mut in_string = false;
            let mut escaped = false;
            for (offset, c) in candidate[start..].char_indices() {
                if in_string {
                    if escaped {
                        escaped = false;
                    } else if c == '\\' {
                        escaped = true;
                    } else if c == '"' {
                        in_string = false;
                    }
                    continue;
                }
                match c {
                    '"' => in_string = true,
                    '{' => depth += 1,
                    '}' => {
                        depth = depth.saturating_sub(1);
                        if depth == 0 {
                            let slice = &candidate[start..=start + offset];
                            if let Ok(value) = serde_json::from_str::<Value>(slice) {
                                if value.is_object() {
                                    return Ok(value);
                                }
                            }
                            break;
                        }
                    }
                    _ => {}
                }
            }
        }
    }

    Err(AppError::ai("ИИ вернул ответ в неизвестном формате"))
}

fn run_tesseract(cmd: &str, lang: &str, image: &[u8], ext: &str) -> Result<String, AppError> {
    use std::time::{SystemTime, UNIX_EPOCH};

    let nanos = SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map(|duration| duration.as_nanos())
        .unwrap_or(0);
    let path = std::env::temp_dir().join(format!(
        "cdz-ocr-{}-{nanos}.{ext}",
        std::process::id()
    ));

    std::fs::write(&path, image)?;

    let output = std::process::Command::new(cmd)
        .arg(&path)
        .arg("stdout")
        .arg("-l")
        .arg(lang)
        .arg("--psm")
        .arg("6")
        .output();
    let _ = std::fs::remove_file(&path);

    let output = output.map_err(|error| {
        AppError::new(
            422,
            "ocr_missing",
            format!("Tesseract не найден или не запускается: {error}"),
        )
    })?;

    if !output.status.success() {
        let stderr = String::from_utf8_lossy(&output.stderr);
        let detail: String = stderr.chars().take(300).collect();
        return Err(AppError::new(422, "ocr_failed", format!("Tesseract: {detail}")));
    }

    Ok(clean_ocr(&String::from_utf8_lossy(&output.stdout)))
}

fn clean_ocr(raw: &str) -> String {
    const NOISE: &[&str] = &[
        "задание",
        "вопрос",
        "ответ",
        "проверить",
        "далее",
        "назад",
        "отправить",
        "пропустить",
        "цдз",
        "мэш",
        "московская электронная школа",
        "варианты ответа",
        "выберите ответ",
        "всего заданий",
        "завершить",
    ];

    raw.lines()
        .map(str::trim)
        .filter(|line| !line.is_empty())
        .filter(|line| {
            let lower = line.to_lowercase();
            if NOISE.contains(&lower.as_str()) {
                return false;
            }
            if line.chars().all(|ch| ch.is_ascii_digit() || ch == '/') {
                return false;
            }
            line.chars().count() >= 2
        })
        .collect::<Vec<_>>()
        .join("\n")
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn parses_fenced_and_prose_json() {
        let fenced = "```json\n{\"answer\": 4, \"confidence\": 1}\n```";
        let v = parse_json(fenced).unwrap();
        assert_eq!(value_to_text(&v["answer"]), "4");

        let noisy = "Пояснение {x}: вот результат:\n{\"answer\": \"Азот\", \"answer_index\": 1}\nГотово.";
        let v = parse_json(noisy).unwrap();
        assert_eq!(value_to_text(&v["answer"]), "Азот");
    }

    #[test]
    fn converts_numbers_and_arrays_to_text() {
        assert_eq!(value_to_text(&json!(42)), "42");
        assert_eq!(value_to_text(&json!(["первый", 2])), "первый; 2");
        assert_eq!(value_to_text(&json!(true)), "Да");
    }

    #[test]
    fn resolves_single_and_multi_choice_cyrillic_indexes() {
        let opts = vec![
            "Кислород".to_string(),
            "Азот".to_string(),
            "Водород".to_string(),
            "Аргон".to_string(),
        ];
        assert_eq!(resolve_answer_indexes(&opts, &[], -1, "азот"), vec![1]);
        assert_eq!(resolve_answer_indexes(&opts, &[], -1, "2) АЗОТ"), vec![1]);
        assert_eq!(resolve_answer_indexes(&opts, &[3, 1, 1], -1, "anything"), vec![1, 3]);
        assert_eq!(
            resolve_answer_indexes(&opts, &[], -1, "кислород; водород"),
            vec![0, 2]
        );
    }

    #[test]
    fn solve_prompt_includes_dropdown_rules() {
        let p = solve_prompt(
            "Узлы работают как [Пропуск 1: биологические | химические] фильтры",
            &[],
            "Биология",
            None,
        );
        assert!(p.contains("[Пропуск 1:"));
        assert!(p.contains("Пропуск 1: вариант А; Пропуск 2: вариант Г"));
    }

    #[test]
    fn clears_options_for_matching_tasks() {
        let opts: Vec<String> = (1..=8).map(|i| format!("Вариант {i}")).collect();
        let all_idx: Vec<usize> = (0..8).collect();
        assert!(is_structured_non_choice(
            "Установите соответствие между объектами двух столбцов. Распределите по группам работу сердца.",
            "ударный объём сердца большой — Сердце тренированного человека; ударный объём сердца небольшой — Сердце нетренированного человека",
            &opts,
            &all_idx,
        ));
    }

    #[test]
    fn clears_options_for_sequence_tasks() {
        let opts = vec!["Капилляры".to_string(), "Сосуды".to_string(), "Протоки".to_string()];
        let all_idx = vec![0, 1, 2];
        assert!(is_structured_non_choice(
            "Установите правильную последовательность движения лимфы.",
            "Шаг 1: Капилляры; Шаг 2: Сосуды; Шаг 3: Протоки",
            &opts,
            &all_idx,
        ));
    }

    #[test]
    fn keeps_normal_multi_choice_intact() {
        let opts: Vec<String> = (1..=6).map(|i| format!("Ответ {i}")).collect();
        assert!(!is_structured_non_choice(
            "Выберите три правильных ответа. Лимфатическая система представлена:",
            "Ответ 1; Ответ 3; Ответ 5",
            &opts,
            &[0, 2, 4],
        ));
    }

    #[test]
    fn parses_json_with_unescaped_latex_frac_and_sqrt() {
        let raw = r#"{"answer":"Поле 1: $-\frac{5}{3}$; Поле 2: $\frac{5}{16}$","explanation":"$\sqrt{25} \cdot 2 \neq 9$, строка 1\nстрока 2"}"#;
        let v = parse_json(raw).expect("must parse unescaped latex inside JSON");
        let ans = value_to_text(&v["answer"]);
        let expl = value_to_text(&v["explanation"]);
        assert!(!ans.contains('\u{000c}'));
        assert!(ans.contains(r"\frac{5}{3}"));
        assert!(ans.contains(r"\frac{5}{16}"));
        assert!(expl.contains(r"\sqrt{25}"));
        assert!(expl.contains(r"\cdot"));
        assert!(expl.contains(r"\neq"));
        assert!(expl.contains("строка 1\nстрока 2"));
    }
}
