use std::collections::HashMap;
use std::sync::{Arc, Mutex};
use std::time::{Duration, Instant};

use serde_json::{json, Value};

use crate::error::AppError;
use crate::service::{self, Ctx};

const WAITING: &str = "⏳ Смотрю скриншот и решаю…";
const RETRYING: &str = "🔄 Перерешиваю другой моделью…";

#[derive(Clone)]
struct Bucket {
    count: u32,
    reset_at: Instant,
}

#[derive(Clone)]
pub struct Telegram {
    ctx: Ctx,
    token: String,
    client: reqwest::Client,
    limits: Arc<Mutex<HashMap<i64, Bucket>>>,
}

pub fn spawn(ctx: Ctx) {
    if ctx.config.bot_token.is_empty() {
        return;
    }
    let bot = Telegram {
        token: ctx.config.bot_token.clone(),
        client: reqwest::Client::builder()
            .connect_timeout(Duration::from_secs(5))
            .timeout(Duration::from_secs(60))
            .build()
            .expect("http client"),
        limits: Arc::new(Mutex::new(HashMap::new())),
        ctx,
    };
    tokio::spawn(async move { bot.run().await });
}

fn escape_html(value: &str) -> String {
    value
        .replace('&', "&amp;")
        .replace('<', "&lt;")
        .replace('>', "&gt;")
        .replace('"', "&quot;")
}

fn cut(value: &str, limit: usize) -> String {
    let trimmed = value.trim();
    if trimmed.chars().count() <= limit {
        return trimmed.to_string();
    }
    let mut out: String = trimmed.chars().take(limit.saturating_sub(1)).collect();
    out.push('…');
    out
}

/// Убирает LaTeX-разметку `$...$` для аккуратного чтения в Telegram.
pub fn strip_tex_delimiters(raw: &str) -> String {
    let mut out = raw
        .replace("$$", "")
        .replace('$', "")
        .replace(r"\cdot", "·")
        .replace(r"\times", "×")
        .replace(r"\leq", "≤")
        .replace(r"\le", "≤")
        .replace(r"\geq", "≥")
        .replace(r"\ge", "≥")
        .replace(r"\neq", "≠")
        .replace(r"\approx", "≈")
        .replace(r"\pm", "±")
        .replace(r"\pi", "π")
        .replace(r"\infty", "∞")
        .replace(r"\rightarrow", "→")
        .replace(r"\to", "→")
        .replace(r"\left", "")
        .replace(r"\right", "");

    while let Some(pos) = out.find(r"\frac{") {
        let rest = &out[pos + 6..];
        let Some((num, after_num)) = read_braced(rest) else {
            break;
        };
        if let Some(den_rest) = after_num.strip_prefix('{') {
            if let Some((den, tail)) = read_braced(den_rest) {
                let replacement = format!("({num})/({den})");
                out = format!("{}{}{}", &out[..pos], replacement, tail);
                continue;
            }
        }
        break;
    }

    while let Some(pos) = out.find(r"\sqrt{") {
        let rest = &out[pos + 6..];
        let Some((inner, tail)) = read_braced(rest) else {
            break;
        };
        out = format!("{}√({}){}", &out[..pos], inner, tail);
    }

    out
}

fn read_braced(input: &str) -> Option<(&str, &str)> {
    let mut depth = 1usize;
    for (idx, ch) in input.char_indices() {
        match ch {
            '{' => depth += 1,
            '}' => {
                depth -= 1;
                if depth == 0 {
                    return Some((&input[..idx], &input[idx + 1..]));
                }
            }
            _ => {}
        }
    }
    None
}

fn format_answer(result: &service::SolveResult) -> String {
    let answer = &result.answer;
    let mut lines: Vec<String> = Vec::new();

    if !answer.subject.is_empty() {
        lines.push(format!("<b>{}</b>", escape_html(&cut(&answer.subject, 80))));
    }
    let clean_q = strip_tex_delimiters(&answer.question);
    lines.push(format!("<i>{}</i>", escape_html(&cut(&clean_q, 800))));
    lines.push(String::new());

    if !answer.options.is_empty() {
        for (index, option) in answer.options.iter().take(10).enumerate() {
            let is_correct = if !answer.answer_indexes.is_empty() {
                answer.answer_indexes.contains(&index)
            } else {
                index as i32 == answer.answer_index
            };
            let mark = if is_correct { "✅" } else { "▫️" };
            let clean_opt = strip_tex_delimiters(option);
            lines.push(format!("{mark} {}", escape_html(&cut(&clean_opt, 160))));
        }
        lines.push(String::new());
    }

    let clean_ans = strip_tex_delimiters(&answer.answer);
    lines.push(format!(
        "<b>Ответ:</b> {}",
        escape_html(&cut(&clean_ans, 500))
    ));

    if !answer.explanation.is_empty() {
        let clean_expl = strip_tex_delimiters(&answer.explanation);
        lines.push(String::new());
        lines.push(format!(
            "<blockquote>{}</blockquote>",
            escape_html(&cut(&clean_expl, 650))
        ));
    }

    lines.push(String::new());
    if answer.cached {
        lines.push("⚡ Из базы проверенных ответов".to_string());
    } else {
        let secs = (result.elapsed_ms as f64 / 1000.0).max(0.1);
        lines.push(format!("🤖 Решено ИИ · {secs:.1} с"));
        if answer.confidence < 0.6 {
            lines.push("⚠️ ИИ не уверен — перепроверьте решение.".to_string());
        }
        lines.push(
            "<b>Ответ верный?</b> Нажмите «✅ Верно», чтобы запомнить его в базе для остальных."
                .to_string(),
        );
    }

    lines.join("\n")
}

fn keyboard(result: &service::SolveResult) -> Value {
    let id = result.answer.id;
    if result.cached {
        json!({
            "inline_keyboard": [
                [
                    { "text": "📄 Скачать TXT", "callback_data": format!("txt:{id}") },
                    { "text": "🔄 Ошибка — перерешать", "callback_data": format!("retry:{id}") }
                ]
            ]
        })
    } else {
        json!({
            "inline_keyboard": [
                [
                    { "text": "✅ Верно — запомнить", "callback_data": format!("vote:{id}:1") },
                    { "text": "❌ Неверно — перерешать", "callback_data": format!("retry:{id}") }
                ],
                [
                    { "text": "📄 Скачать TXT", "callback_data": format!("txt:{id}") }
                ]
            ]
        })
    }
}

fn txt_only_keyboard(id: u64) -> Value {
    json!({
        "inline_keyboard": [
            [
                { "text": "📄 Скачать TXT", "callback_data": format!("txt:{id}") }
            ]
        ]
    })
}

pub async fn push_html(ctx: &Ctx, chat_id: i64, html: &str, markup: Option<Value>) -> bool {
    let token = ctx.config.bot_token.trim();
    if token.is_empty() || chat_id == 0 {
        return false;
    }
    let mut params = json!({
        "chat_id": chat_id,
        "text": html,
        "parse_mode": "HTML",
        "link_preview_options": { "is_disabled": true }
    });
    if let Some(m) = markup {
        params["reply_markup"] = m;
    }

    match ctx
        .http
        .post(format!("https://api.telegram.org/bot{token}/sendMessage"))
        .json(&params)
        .send()
        .await
    {
        Ok(resp) => {
            let data: Value = resp.json().await.unwrap_or(Value::Null);
            if data["ok"].as_bool() == Some(true) {
                true
            } else {
                let desc = data["description"].as_str().unwrap_or("ошибка Telegram");
                eprintln!("[bot] push_html: {desc}");
                false
            }
        }
        Err(error) => {
            eprintln!("[bot] push_html: {}", error.without_url());
            false
        }
    }
}

pub fn ext_control_keyboard(sheet_url: Option<&str>, total_tasks: usize, busy: bool) -> Value {
    let second_btn = if busy {
        json!({ "text": "⏹ Остановить", "callback_data": "ext:stop" })
    } else {
        json!({ "text": "🚀 Все задания", "callback_data": "ext:walk_all" })
    };

    let mut rows: Vec<Vec<Value>> = vec![
        vec![
            json!({ "text": "🔍 Текущее", "callback_data": "ext:solve_current" }),
            second_btn,
        ],
        vec![
            json!({ "text": "📊 Статус", "callback_data": "ext:status" }),
            json!({ "text": "📋 Сводка", "callback_data": "ext:send_summary" }),
        ],
    ];

    let count = total_tasks.min(10);
    if count > 0 {
        let mut num_row = Vec::new();
        for n in 1..=count {
            num_row.push(json!({
                "text": format!("№{n}"),
                "callback_data": format!("ext:num:{n}")
            }));
            if num_row.len() == 5 {
                rows.push(num_row);
                num_row = Vec::new();
            }
        }
        if !num_row.is_empty() {
            rows.push(num_row);
        }
    }

    if let Some(url) = sheet_url.filter(|u| u.starts_with("https://") || u.starts_with("http://")) {
        rows.push(vec![json!({
            "text": "🌐 Все ответы на сайте",
            "url": url
        })]);
    }

    json!({ "inline_keyboard": rows })
}

pub fn format_ext_answer_push(
    task_num: Option<u32>,
    subject: &str,
    question: &str,
    answer: &str,
    explanation: &str,
    sheet_url: Option<&str>,
) -> String {
    let mut lines: Vec<String> = Vec::new();
    let header = match (task_num, subject.trim().is_empty()) {
        (Some(n), false) => format!(
            "<b>Задание №{n}</b> · {}",
            escape_html(&cut(subject, 60))
        ),
        (Some(n), true) => format!("<b>Задание №{n}</b>"),
        (None, false) => format!("<b>{}</b>", escape_html(&cut(subject, 60))),
        (None, true) => "<b>Ответ из расширения</b>".to_string(),
    };
    lines.push(header);

    let clean_q = strip_tex_delimiters(question);
    if !clean_q.trim().is_empty() {
        lines.push(format!("<i>{}</i>", escape_html(&cut(&clean_q, 520))));
    }
    lines.push(String::new());

    let clean_a = strip_tex_delimiters(answer);
    lines.push(format!(
        "<b>Ответ:</b> {}",
        escape_html(&cut(&clean_a, 750))
    ));

    let clean_e = strip_tex_delimiters(explanation);
    if !clean_e.trim().is_empty() {
        lines.push(String::new());
        lines.push(format!(
            "<blockquote>{}</blockquote>",
            escape_html(&cut(&clean_e, 550))
        ));
    }

    if let Some(url) = sheet_url.filter(|u| !u.is_empty()) {
        lines.push(String::new());
        lines.push(format!(
            "<a href=\"{}\">🌐 Открыть все ответы на сайте</a>",
            escape_html(url)
        ));
    }

    lines.join("\n")
}

pub fn format_sheet_tg_summary(sheet: &crate::store::SharedSheet, site: &str) -> String {
    let base = site.trim_end_matches('/');
    let sheet_url = format!("{base}/s/{}", sheet.code);
    let txt_url = format!("{base}/s/{}/txt", sheet.code);

    let mut body = format!(
        "📋 <b>{}</b>\nЗаданий: <b>{}</b>\n\n",
        escape_html(&cut(&sheet.title, 100)),
        sheet.items.len()
    );

    let footer = format!(
        "\n<a href=\"{}\">🌐 Страница со всеми ответами</a> · <a href=\"{}\">📄 Скачать TXT</a>",
        escape_html(&sheet_url),
        escape_html(&txt_url)
    );
    let max_body = 3850usize.saturating_sub(footer.chars().count());

    let mut included = 0usize;
    for (idx, item) in sheet.items.iter().enumerate() {
        let num = item
            .task_num
            .map(|n| format!("№{n}"))
            .unwrap_or_else(|| format!("#{}", idx + 1));
        let clean_q = strip_tex_delimiters(&item.question);
        let clean_a = strip_tex_delimiters(&item.answer);
        let chunk = format!(
            "<b>{num}</b> · {}\n✅ <b>{}</b>\n\n",
            escape_html(&cut(&clean_q, 140)),
            escape_html(&cut(&clean_a, 240))
        );
        if body.chars().count() + chunk.chars().count() > max_body {
            break;
        }
        body.push_str(&chunk);
        included += 1;
    }

    if included < sheet.items.len() {
        body.push_str(&format!(
            "<i>…и ещё {} зад. — смотрите полностью на сайте.</i>\n",
            sheet.items.len() - included
        ));
    }

    body.push_str(&footer);
    body
}

impl Telegram {
    async fn api(&self, method: &str, params: Value) -> Result<Value, AppError> {
        let response = self
            .client
            .post(format!("https://api.telegram.org/bot{}/{}", self.token, method))
            .json(&params)
            .send()
            .await
            .map_err(|error| AppError::ai(format!("Telegram ({method}): {}", error.without_url())))?;

        let data: Value = response
            .json()
            .await
            .map_err(|error| AppError::ai(format!("Telegram ({method}): {}", error.without_url())))?;

        if data["ok"].as_bool() != Some(true) {
            let description = data["description"].as_str().unwrap_or("неизвестная ошибка");
            return Err(AppError::ai(format!("Telegram ({method}): {description}")));
        }
        Ok(data["result"].clone())
    }

    async fn get_updates(&self, offset: i64) -> Result<Vec<Value>, AppError> {
        let data = self
            .api(
                "getUpdates",
                json!({
                    "offset": offset,
                    "timeout": 40,
                    "allowed_updates": ["message", "callback_query"]
                }),
            )
            .await?;
        Ok(data.as_array().cloned().unwrap_or_default())
    }

    async fn run(self) {
        println!("Бот запущен (long polling).");
        let _ = self
            .api(
                "setMyCommands",
                json!({
                    "commands": [
                        { "command": "start", "description": "Как пользоваться ботом" },
                        { "command": "ext", "description": "Управление расширением в браузере" },
                        { "command": "help", "description": "Советы по скриншотам и командам" }
                    ]
                }),
            )
            .await;

        let mut offset: i64 = 0;
        loop {
            match self.get_updates(offset).await {
                Ok(updates) => {
                    for update in updates {
                        if let Some(id) = update["update_id"].as_i64() {
                            offset = id + 1;
                        }
                        let bot = self.clone();
                        tokio::spawn(async move {
                            bot.handle_update(update).await;
                        });
                    }
                }
                Err(error) => {
                    eprintln!("[bot] {error}");
                    tokio::time::sleep(Duration::from_secs(3)).await;
                }
            }
        }
    }

    fn has_quota(&self, user_id: i64) -> bool {
        let limit = self.ctx.config.daily_per_user;
        let mut limits = self.limits.lock().unwrap();
        let now = Instant::now();
        if limits.len() > 10_000 {
            limits.retain(|_, bucket| bucket.reset_at > now);
        }
        match limits.get_mut(&user_id) {
            Some(bucket) => {
                if bucket.reset_at <= now {
                    bucket.count = 0;
                    bucket.reset_at = now + Duration::from_secs(24 * 60 * 60);
                }
                bucket.count < limit
            }
            None => limit > 0,
        }
    }

    fn consume_quota(&self, user_id: i64) {
        let mut limits = self.limits.lock().unwrap();
        let now = Instant::now();
        let bucket = limits.entry(user_id).or_insert_with(|| Bucket {
            count: 0,
            reset_at: now + Duration::from_secs(24 * 60 * 60),
        });
        if bucket.reset_at <= now {
            bucket.count = 0;
            bucket.reset_at = now + Duration::from_secs(24 * 60 * 60);
        }
        bucket.count = bucket.count.saturating_add(1);
    }

    async fn handle_update(self, update: Value) {
        if !update["callback_query"].is_null() {
            self.handle_callback(&update["callback_query"]).await;
            return;
        }
        let message = &update["message"];
        if message.is_null() {
            return;
        }
        let chat_id = message["chat"]["id"].as_i64().unwrap_or(0);
        let user_id = message["from"]["id"].as_i64().unwrap_or(chat_id);
        let username = message["from"]["username"].as_str().unwrap_or("");
        if chat_id == 0 {
            return;
        }

        if let Some(text) = message["text"].as_str() {
            if text.starts_with('/') {
                self.handle_command(chat_id, user_id, username, text).await;
                return;
            }
            self.handle_text(chat_id, user_id, text).await;
            return;
        }

        if let Some(photos) = message["photo"].as_array() {
            if let Some(largest) = photos.last() {
                if let Some(file_id) = largest["file_id"].as_str() {
                    let hint = message["caption"].as_str().unwrap_or("");
                    self.handle_photo(chat_id, user_id, file_id, hint).await;
                }
            }
            return;
        }

        if let Some(document) = message["document"].as_object() {
            let mime = document
                .get("mime_type")
                .and_then(|value| value.as_str())
                .unwrap_or("");
            if mime.starts_with("image/") {
                if let Some(file_id) = document.get("file_id").and_then(|value| value.as_str()) {
                    let hint = message["caption"].as_str().unwrap_or("");
                    self.handle_photo(chat_id, user_id, file_id, hint).await;
                }
            } else {
                self.send(chat_id, "Пришлите картинку или скриншот (PNG, JPG или WEBP).", None)
                    .await;
            }
        }
    }

    async fn handle_command(&self, chat_id: i64, user_id: i64, username: &str, text: &str) {
        let mut parts = text.split_whitespace();
        let raw_cmd = parts.next().unwrap_or("");
        let arg = parts.next().unwrap_or("").trim();
        let command = raw_cmd.split('@').next().unwrap_or("");
        let site = self.ctx.config.public_url.trim_end_matches('/');
        let site_html = escape_html(site);

        match command {
            "/start" => {
                if let Some(pair_code) = arg.strip_prefix("ext_") {
                    if pair_code.is_empty() {
                        self.send(
                            chat_id,
                            "⚠️ Некорректная ссылка привязки. Откройте настройки расширения (⚙) и нажмите «Подключить Telegram-бот».",
                            None,
                        )
                        .await;
                        return;
                    }
                    match self
                        .ctx
                        .ext_bridge
                        .confirm_pending_pair(pair_code, chat_id, username)
                    {
                        Ok(()) => {
                            let msg = "✅ <b>Подтверждаю привязку браузера!</b>\n\n\
                                       Подождите 1–2 секунды — расширение автоматически сохранит защищённую сессию.\n\n\
                                       Новые ответы и ссылки на страницы с разбором будут приходить сюда, \
                                       а кнопками ниже можно управлять разбором на открытой вкладке МЭШ.";
                            self.send(chat_id, msg, Some(ext_control_keyboard(None, 0, false)))
                                .await;
                        }
                        Err(err_msg) => {
                            self.send(chat_id, &format!("⚠️ {}", escape_html(err_msg)), None)
                                .await;
                        }
                    }
                    return;
                }

                let body = format!(
                    "🧩 <b>РешуЦДЗ — помощник в браузере</b>\n\n\
                     Разбор заданий, объяснения и личная база ответов. В расширении можно использовать собственный ключ DeepSeek или OpenRouter.\n\n\
                     🌐 <a href=\"{site_html}\">Страница проекта</a>\n\
                     📦 <a href=\"{site_html}/extension\">Скачать и установить расширение</a>\n\
                     📣 <a href=\"https://t.me/CDZGIVE\">Канал обновлений @CDZGIVE</a>\n\n\
                     Откройте «Ключи и модели» в расширении, добавьте ключ и выберите режим. Никому не отправляйте API-ключ в чат.\n\n\
                     /ext — управление привязанным расширением\n\
                     /help — как пользоваться\n\
                     /privacy — данные и условия\n\n\
                     ИИ может ошибаться: проверяйте решение перед отправкой работы."
                );
                let links = json!({"inline_keyboard": [
                    [{"text": "📦 Скачать расширение", "url": format!("{site}/extension")}],
                    [{"text": "📣 Канал обновлений", "url": "https://t.me/CDZGIVE"}, {"text": "🌐 Сайт", "url": site}]
                ]});
                self.send(chat_id, &body, Some(links)).await;
            }
            "/extension" => {
                self.send(chat_id, &format!("📦 <b>Установка РешуЦДЗ</b>\n\nСкачайте архив, распакуйте и загрузите папку на странице расширений браузера. Затем откройте «Ключи и модели» и добавьте собственный ключ.\n\nИнструкция: {site_html}/extension"), None).await;
            }
            "/news" => {
                self.send(chat_id, "📣 Новости, обновления и инструкции проекта: <a href=\"https://t.me/CDZGIVE\">@CDZGIVE</a>", None).await;
            }
            "/privacy" => {
                self.send(chat_id, &format!("🔎 <b>Данные и условия</b>\n\n<a href=\"{site_html}/privacy\">Политика конфиденциальности</a>\n<a href=\"{site_html}/terms\">Условия использования</a>\n\nВ личном режиме расширение отправляет задания напрямую выбранному ИИ-провайдеру. Серверный режим, Telegram и общие страницы используют сервер проекта. Никогда не присылайте ключи в чат."), None).await;
            }
            "/help" => {
                let body = format!(
                    "<b>Как пользоваться РешуЦДЗ</b>\n\n\
                     1. Установите расширение: {site_html}/extension\n\
                     2. Откройте «Ключи и модели», выберите провайдера и добавьте собственный API-ключ.\n\
                     3. Откройте задание и нажмите Alt+S для разбора либо отдельную кнопку автопрохождения.\n\n\
                     Автопрохождение поддерживает распознанные варианты, обычные поля и списки; на сложном элементе останавливается. Финальная сдача отдельно включается в настройках. Esc останавливает процесс.\n\n\
                     В личном режиме ответы сохраняются в браузере. Передача разборов сайту и Telegram разрешается отдельно. Прежний серверный режим также доступен.\n\n\
                     В боте можно по-прежнему отправить текст или фото для серверного разбора. Не отправляйте ФИО, оценки, контакты и ключи.\n\n\
                     📣 Обновления: @CDZGIVE\n\
                     /privacy — данные и условия"
                );
                self.send(chat_id, &body, None).await;
            }
            "/ext" | "/panel" => {
                if arg.eq_ignore_ascii_case("unlink") {
                    if let Some(old) = self.ctx.store.find_tg_session_by_chat(chat_id) {
                        self.ctx.ext_bridge.clear_session(&old.session_hash);
                    }
                    let _ = self.ctx.store.delete_tg_session_by_chat(chat_id);
                    self.send(
                        chat_id,
                        "🔌 Связка с расширением отключена. Привязать заново можно в настройках (⚙) панели РешуЦДЗ.",
                        None,
                    )
                    .await;
                    return;
                }
                self.send_ext_status_card(chat_id).await;
            }
            "/admin" => {
                if !self.ctx.config.admin_ids.contains(&user_id) {
                    self.send(chat_id, "Команда только для админа.", None).await;
                    return;
                }
                let stats = self.ctx.store.stats();
                let text = format!(
                    "📊 <b>Статистика</b>\n\
                     Проверенных в базе: {}\n\
                     Ожидают проверки: {}\n\
                     Всего записей: {}\n\
                     Выдано из базы: {}\n\
                     Оценки: 👍 {} / 👎 {}",
                    stats.answers,
                    stats.pending,
                    stats.answers_total,
                    stats.served,
                    stats.votes_up,
                    stats.votes_down
                );
                self.send(chat_id, &text, None).await;
            }
            _ => {
                self.send(chat_id, "Не знаю такую команду. Напишите /help.", None)
                    .await;
            }
        }
    }

    async fn send_ext_status_card(&self, chat_id: i64) {
        let site = self.ctx.config.public_url.trim_end_matches('/');
        let Some(sess) = self.ctx.store.find_tg_session_by_chat(chat_id) else {
            let msg = format!(
                "🧩 <b>Расширение пока не привязано</b>\n\n\
                 1. Установите расширение с {}/extension.\n\
                 2. Откройте задание на МЭШ и нажмите кнопку РешуЦДЗ.\n\
                 3. Нажмите <b>⚙ Настройки → «Подключить Telegram-бот»</b>.",
                escape_html(site)
            );
            self.send(chat_id, &msg, None).await;
            return;
        };

        let status = self.ctx.ext_bridge.status(&sess.session_hash);
        let now = crate::store::now_unix();
        let sheet_code = status
            .as_ref()
            .map(|s| s.sheet_code.clone())
            .filter(|c| !c.is_empty())
            .unwrap_or_else(|| sess.last_sheet_code.clone());
        let sheet_url = if !sheet_code.is_empty() && self.ctx.store.find_sheet(&sheet_code).is_some()
        {
            Some(format!("{site}/s/{sheet_code}"))
        } else {
            None
        };

        let (body, total_tasks, busy) = if let Some(st) = status {
            let online = now.saturating_sub(st.updated_at) <= 25;
            let state_line = if !online {
                "⚪️ Вкладка браузера сейчас не отвечает (откройте тест МЭШ с панелью РешуЦДЗ)"
            } else if st.busy {
                "⏳ Сейчас идёт разбор заданий…"
            } else {
                "🟢 Вкладка на связи и готова к командам"
            };
            let mode_label = if st.mode == "auto" {
                "Авто-разбор"
            } else {
                "Обычный"
            };
            let mut lines = vec![format!("🎮 <b>Пульт расширения</b>\n{state_line}")];
            if !st.page_title.is_empty() {
                lines.push(format!("<b>Тест:</b> {}", escape_html(&cut(&st.page_title, 90))));
            }
            lines.push(format!("<b>Режим:</b> {mode_label}"));
            if st.total_tasks > 0 || st.solved_count > 0 {
                lines.push(format!(
                    "<b>Прогресс:</b> разобрано {} из {}",
                    st.solved_count,
                    st.total_tasks.max(st.solved_count)
                ));
            }
            if let Some(active) = st.active_task {
                lines.push(format!("<b>Открыто задание:</b> №{active}"));
            }
            if let Some(ref url) = sheet_url {
                lines.push(format!(
                    "\n🌐 <a href=\"{}\">Страница со всеми ответами</a>",
                    escape_html(url)
                ));
            }
            lines.push("\n<i>Отключить браузер: /ext unlink</i>".to_string());
            (lines.join("\n"), st.total_tasks, st.busy)
        } else {
            let mut msg = "🎮 <b>Пульт расширения</b>\n\n\
                           ⚪️ Браузер привязан, но активная вкладка МЭШ ещё не выходила на связь.\n\
                           Откройте тест на МЭШ и панель РешуЦДЗ."
                .to_string();
            if let Some(ref url) = sheet_url {
                msg.push_str(&format!(
                    "\n\n🌐 <a href=\"{}\">Последняя страница ответов</a>",
                    escape_html(url)
                ));
            }
            msg.push_str("\n\n<i>Отключить браузер: /ext unlink</i>");
            (msg, 0, false)
        };

        self.send(
            chat_id,
            &body,
            Some(ext_control_keyboard(sheet_url.as_deref(), total_tasks, busy)),
        )
        .await;
    }

    async fn handle_text(&self, chat_id: i64, user_id: i64, text: &str) {
        if text.trim().chars().count() < 10 {
            self.send(
                chat_id,
                "Скиньте скриншот задания или напишите условие полностью.",
                None,
            )
            .await;
            return;
        }

        match service::lookup_text_cache(&self.ctx, text, "", "telegram") {
            Ok(Some(result)) => {
                let markup = keyboard(&result);
                self.send(chat_id, &format_answer(&result), Some(markup))
                    .await;
                return;
            }
            Ok(None) => {}
            Err(error) => {
                self.send(chat_id, &format!("😔 {}", escape_html(&error.to_string())), None)
                    .await;
                return;
            }
        }

        if !self.has_quota(user_id) {
            self.send(
                chat_id,
                "Дневной лимит новых решений ИИ исчерпан. Готовые ответы из базы на сайте работают без ограничений.",
                None,
            )
            .await;
            return;
        }

        let _ = self
            .api(
                "sendChatAction",
                json!({ "chat_id": chat_id, "action": "typing" }),
            )
            .await;

        match service::solve_text(&self.ctx, text, "", "telegram").await {
            Ok(result) => {
                if !result.cached {
                    self.consume_quota(user_id);
                }
                let markup = keyboard(&result);
                self.send(chat_id, &format_answer(&result), Some(markup))
                    .await;
            }
            Err(error) => {
                self.send(chat_id, &format!("😔 {}", escape_html(&error.to_string())), None)
                    .await;
            }
        }
    }

    async fn handle_photo(&self, chat_id: i64, user_id: i64, file_id: &str, hint: &str) {
        let placeholder = match self.send(chat_id, WAITING, None).await {
            Some(message) => message["message_id"].as_i64(),
            None => None,
        };

        let outcome = async {
            let file = self
                .api("getFile", json!({ "file_id": file_id }))
                .await?;
            let path = file["file_path"]
                .as_str()
                .ok_or_else(|| AppError::bad("Не получилось скачать картинку из Telegram."))?;
            let response = self
                .client
                .get(format!(
                    "https://api.telegram.org/file/bot{}/{}",
                    self.token, path
                ))
                .send()
                .await
                .map_err(|error| AppError::ai(format!("Telegram (file): {}", error.without_url())))?;
            if !response.status().is_success() {
                return Err(AppError::bad("Не получилось скачать картинку из Telegram."));
            }
            let mime = if path.ends_with(".png") {
                "image/png"
            } else if path.ends_with(".webp") {
                "image/webp"
            } else {
                "image/jpeg"
            };
            let bytes = response
                .bytes()
                .await
                .map_err(|error| AppError::ai(format!("Telegram (bytes): {}", error.without_url())))?;

            if let Some(cached) = service::lookup_image_cache(&self.ctx, &bytes, "", "telegram")? {
                return Ok(cached);
            }

            if !self.has_quota(user_id) {
                return Err(AppError::new(
                    429,
                    "rate_limited",
                    "Дневной лимит новых решений ИИ исчерпан. Поиск по готовой базе на сайте работает без ограничений.",
                ));
            }

            let res = service::solve_image(&self.ctx, &bytes, mime, hint, "", "telegram").await?;
            if !res.cached {
                self.consume_quota(user_id);
            }
            Ok(res)
        }
        .await;

        self.deliver_edit_or_send(chat_id, placeholder, outcome).await;
    }

    async fn deliver_edit_or_send(
        &self,
        chat_id: i64,
        placeholder: Option<i64>,
        outcome: Result<service::SolveResult, AppError>,
    ) {
        match outcome {
            Ok(result) => {
                let markup = keyboard(&result);
                let text = format_answer(&result);
                if let Some(message_id) = placeholder {
                    let edited = self
                        .api(
                            "editMessageText",
                            json!({
                                "chat_id": chat_id,
                                "message_id": message_id,
                                "text": text,
                                "parse_mode": "HTML",
                                "link_preview_options": { "is_disabled": true },
                                "reply_markup": markup
                            }),
                        )
                        .await;
                    if edited.is_ok() {
                        return;
                    }
                }
                self.send(chat_id, &text, Some(markup)).await;
            }
            Err(error) => {
                let text = format!("😔 {}", escape_html(&error.to_string()));
                if let Some(message_id) = placeholder {
                    let edited = self
                        .api(
                            "editMessageText",
                            json!({
                                "chat_id": chat_id,
                                "message_id": message_id,
                                "text": text,
                                "parse_mode": "HTML"
                            }),
                        )
                        .await;
                    if edited.is_ok() {
                        return;
                    }
                }
                self.send(chat_id, &text, None).await;
            }
        }
    }

    async fn handle_callback(&self, callback: &Value) {
        let callback_id = callback["id"].as_str().unwrap_or("");
        let data = callback["data"].as_str().unwrap_or("");
        let user_id = callback["from"]["id"].as_i64().unwrap_or(0);
        let parts: Vec<&str> = data.split(':').collect();

        if parts.len() == 2 && parts[0] == "txt" {
            self.handle_txt_callback(callback, callback_id, parts[1])
                .await;
            return;
        }

        if parts.len() >= 2 && parts[0] == "ext" {
            self.handle_ext_callback(callback, callback_id, &parts[1..])
                .await;
            return;
        }

        if parts.len() == 2 && parts[0] == "retry" {
            let id: u64 = parts[1].parse().unwrap_or(0);
            self.handle_retry_callback(callback, callback_id, user_id, id)
                .await;
            return;
        }

        if parts.len() != 3 || parts[0] != "vote" {
            let _ = self
                .api(
                    "answerCallbackQuery",
                    json!({ "callback_query_id": callback_id }),
                )
                .await;
            return;
        }

        let id: u64 = parts[1].parse().unwrap_or(0);
        let helpful = parts[2] == "1";

        let notice = if helpful {
            "Сохранено в базу! Спасибо 🙌"
        } else {
            "Отметил ошибку 👎"
        };

        let _ = self
            .api(
                "answerCallbackQuery",
                json!({ "callback_query_id": callback_id, "text": notice }),
            )
            .await;

        if service::feedback(&self.ctx, id, helpful).is_err() {
            return;
        }

        let message = &callback["message"];
        let chat_id = message["chat"]["id"].as_i64();
        let message_id = message["message_id"].as_i64();
        if let (Some(chat_id), Some(message_id)) = (chat_id, message_id) {
            let _ = self
                .api(
                    "editMessageReplyMarkup",
                    json!({
                        "chat_id": chat_id,
                        "message_id": message_id,
                        "reply_markup": txt_only_keyboard(id)
                    }),
                )
                .await;
        }
    }

    async fn handle_retry_callback(
        &self,
        callback: &Value,
        callback_id: &str,
        user_id: i64,
        id: u64,
    ) {
        if user_id != 0 && !self.has_quota(user_id) {
            let _ = self
                .api(
                    "answerCallbackQuery",
                    json!({
                        "callback_query_id": callback_id,
                        "text": "Лимит на сегодня исчерпан. Попробуйте завтра.",
                        "show_alert": true
                    }),
                )
                .await;
            return;
        }

        let _ = self
            .api(
                "answerCallbackQuery",
                json!({
                    "callback_query_id": callback_id,
                    "text": "Перерешиваю другой моделью…"
                }),
            )
            .await;

        let chat_id = callback["message"]["chat"]["id"].as_i64();
        let message_id = callback["message"]["message_id"].as_i64();
        let Some(chat_id) = chat_id else {
            return;
        };

        if let Some(message_id) = message_id {
            let _ = self
                .api(
                    "editMessageText",
                    json!({
                        "chat_id": chat_id,
                        "message_id": message_id,
                        "text": RETRYING
                    }),
                )
                .await;
        }

        let outcome = service::retry_answer(&self.ctx, id, "telegram").await;
        if outcome.is_ok() && user_id != 0 {
            self.consume_quota(user_id);
        }
        self.deliver_edit_or_send(chat_id, message_id, outcome).await;
    }

    async fn send(&self, chat_id: i64, text: &str, markup: Option<Value>) -> Option<Value> {
        let mut params = json!({
            "chat_id": chat_id,
            "text": text,
            "parse_mode": "HTML",
            "link_preview_options": { "is_disabled": true }
        });
        if let Some(markup) = markup {
            params["reply_markup"] = markup;
        }
        match self.api("sendMessage", params).await {
            Ok(result) => Some(result),
            Err(error) => {
                eprintln!("[bot] sendMessage: {error}");
                None
            }
        }
    }

    async fn handle_txt_callback(&self, callback: &Value, callback_id: &str, raw_id: &str) {
        let id: u64 = raw_id.parse().unwrap_or(0);
        let chat_id = callback["message"]["chat"]["id"].as_i64();
        let answer = self.ctx.store.find_by_id(id);

        let notice = if answer.is_some() {
            "Готово, отправляю файл"
        } else {
            "Ответ не найден"
        };
        let _ = self
            .api(
                "answerCallbackQuery",
                json!({ "callback_query_id": callback_id, "text": notice }),
            )
            .await;

        let (Some(chat_id), Some(answer)) = (chat_id, answer) else {
            return;
        };

        let text = service::answer_txt(&answer, &self.ctx.config.public_url);
        let filename = format!("cdz-otvet-{id}.txt");
        self.send_document(chat_id, &filename, text.into_bytes())
            .await;
    }

    async fn send_document(&self, chat_id: i64, filename: &str, bytes: Vec<u8>) {
        let part = match reqwest::multipart::Part::bytes(bytes)
            .file_name(filename.to_string())
            .mime_str("text/plain")
        {
            Ok(part) => part,
            Err(error) => {
                eprintln!("[bot] sendDocument: {error}");
                return;
            }
        };
        let form = reqwest::multipart::Form::new()
            .text("chat_id", chat_id.to_string())
            .part("document", part);

        match self
            .client
            .post(format!(
                "https://api.telegram.org/bot{}/sendDocument",
                self.token
            ))
            .multipart(form)
            .send()
            .await
        {
            Ok(response) if !response.status().is_success() => {
                let body = response.text().await.unwrap_or_default();
                eprintln!("[bot] sendDocument: {body}");
            }
            Err(error) => eprintln!("[bot] sendDocument: {}", error.without_url()),
            _ => {}
        }
    }

    async fn handle_ext_callback(&self, callback: &Value, callback_id: &str, parts: &[&str]) {
        let chat_id = callback["message"]["chat"]["id"].as_i64().unwrap_or(0);
        if chat_id == 0 {
            let _ = self
                .api(
                    "answerCallbackQuery",
                    json!({ "callback_query_id": callback_id }),
                )
                .await;
            return;
        }

        let Some(sess) = self.ctx.store.find_tg_session_by_chat(chat_id) else {
            let _ = self
                .api(
                    "answerCallbackQuery",
                    json!({
                        "callback_query_id": callback_id,
                        "text": "Браузер не привязан. Нажмите «Подключить Telegram-бот» в настройках расширения (⚙).",
                        "show_alert": true
                    }),
                )
                .await;
            return;
        };

        let mut notice = "Команда отправлена в браузер";
        let mut owned_notice: Option<String> = None;

        match parts {
            ["solve_current"] => {
                self.ctx
                    .ext_bridge
                    .enqueue(&sess.session_hash, "solve_current", None);
                notice = "Запускаю разбор текущего задания…";
            }
            ["walk_all"] => {
                self.ctx
                    .ext_bridge
                    .enqueue(&sess.session_hash, "walk_all", None);
                notice = "Запускаю проход по всем заданиям…";
            }
            ["stop"] => {
                self.ctx.ext_bridge.enqueue(&sess.session_hash, "stop", None);
                notice = "Останавливаю разбор…";
            }
            ["num", raw_n] => {
                if let Ok(n) = raw_n.parse::<u32>() {
                    if (1..=99).contains(&n) {
                        self.ctx
                            .ext_bridge
                            .enqueue(&sess.session_hash, "solve_num", Some(n));
                        owned_notice = Some(format!("Отправил: задание №{n}"));
                    }
                }
            }
            ["status"] => {
                let _ = self
                    .api(
                        "answerCallbackQuery",
                        json!({ "callback_query_id": callback_id, "text": "Обновляю статус…" }),
                    )
                    .await;
                self.send_ext_status_card(chat_id).await;
                return;
            }
            ["send_summary"] => {
                let status = self.ctx.ext_bridge.status(&sess.session_hash);
                let sheet_code = status
                    .as_ref()
                    .map(|s| s.sheet_code.clone())
                    .filter(|c| !c.is_empty())
                    .unwrap_or_else(|| sess.last_sheet_code.clone());
                if !sheet_code.is_empty() {
                    if let Some(sheet) = self.ctx.store.find_sheet(&sheet_code) {
                        let _ = self
                            .api(
                                "answerCallbackQuery",
                                json!({ "callback_query_id": callback_id, "text": "Отправляю сводку" }),
                            )
                            .await;
                        let site = self.ctx.config.public_url.trim_end_matches('/');
                        let sheet_url = format!("{site}/s/{}", sheet.code);
                        let html = format_sheet_tg_summary(&sheet, site);
                        let markup = ext_control_keyboard(
                            Some(&sheet_url),
                            status.as_ref().map(|s| s.total_tasks).unwrap_or(sheet.items.len()),
                            status.as_ref().map(|s| s.busy).unwrap_or(false),
                        );
                        self.send(chat_id, &html, Some(markup)).await;
                        return;
                    }
                }
                self.ctx
                    .ext_bridge
                    .enqueue(&sess.session_hash, "send_summary", None);
                notice = "Запрашиваю сводку из браузера…";
            }
            _ => {
                notice = "Неизвестная команда";
            }
        }

        let _ = self
            .api(
                "answerCallbackQuery",
                json!({
                    "callback_query_id": callback_id,
                    "text": owned_notice.as_deref().unwrap_or(notice)
                }),
            )
            .await;
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn cleans_latex_for_telegram() {
        let s = strip_tex_delimiters(r"Корень уравнения $\frac{3}{4}x = \sqrt{9}$");
        assert_eq!(s, "Корень уравнения (3)/(4)x = √(9)");
    }

    #[test]
    fn formats_ext_push_and_escapes_html() {
        let html = format_ext_answer_push(
            Some(3),
            "Алгебра",
            "Найдите x < 5 & $2^2$",
            "x = 4",
            "Потому что <b>так</b>",
            Some("https://cdzgive.click/s/abc123def456"),
        );
        assert!(html.contains("Задание №3"));
        assert!(html.contains("&lt; 5 &amp;"));
        assert!(html.contains("&lt;b&gt;так&lt;/b&gt;"));
        assert!(html.contains("https://cdzgive.click/s/abc123def456"));
    }

    #[test]
    fn builds_ext_control_keyboard_with_task_numbers() {
        let kb = ext_control_keyboard(Some("https://cdzgive.click/s/code12345678"), 7, true);
        let rows = kb["inline_keyboard"].as_array().unwrap();
        assert_eq!(rows[0][1]["callback_data"], "ext:stop");
        assert_eq!(rows[2].as_array().unwrap().len(), 5);
        assert_eq!(rows[3].as_array().unwrap().len(), 2);
        assert_eq!(
            rows.last().unwrap()[0]["url"],
            "https://cdzgive.click/s/code12345678"
        );
    }
}
