use std::env;
use std::path::PathBuf;

/// Один настроенный маршрут: провайдер, слот ключа, URL, ключ и конкретная модель.
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct RouteConfig {
    pub provider: &'static str,
    pub slot_id: String,
    pub base_url: String,
    pub api_key: String,
    pub model: String,
}

impl RouteConfig {
    pub fn catalog_label(&self) -> String {
        if self.provider == "plusvibe" {
            self.model.clone()
        } else {
            format!("{}/{}", self.provider, self.model)
        }
    }
}

#[derive(Clone, Debug)]
pub struct Config {
    pub host: String,
    pub port: u16,
    pub data_dir: PathBuf,
    pub public_url: String,
    pub bot_token: String,
    pub bot_username: String,
    pub admin_ids: Vec<i64>,
    pub admin_token: String,
    pub admin_path: String,
    pub db_export_key: String,
    pub action_secret: String,
    pub gigachat_oauth_url: String,
    pub gigachat_scope: String,
    pub vision_routes: Vec<RouteConfig>,
    pub solve_routes: Vec<RouteConfig>,
    pub retry_routes: Vec<RouteConfig>,
    pub tesseract_cmd: String,
    pub tesseract_lang: String,
    pub provider_cooldown_secs: u64,
    pub ai_timeout_secs: u64,
    pub daily_per_ip: u32,
    pub daily_per_user: u32,
    pub max_image_bytes: usize,
    pub cache_threshold: f64,
}

const DEFAULT_VISION_MODELS: &str = "plusvibe/deepseek-v4.1-flash-1017-fast,plusvibe/openai/gpt-4o-mini,plusvibe/deepseek-v4.1-flash-1017,nvidia/nvidia/nemotron-3.5-super-vl-120b-a12b,openrouter/nvidia/nemotron-3.5-super-vl:free,nvidia/nvidia/nemotron-3.5-bolt-e4b,openrouter/nvidia/nemotron-3-nano-omni-30b-a3b-reasoning:free,openrouter/meta/muse-ember-1.1:free,openrouter/openrouter/free";
const DEFAULT_SOLVE_MODELS: &str = "plusvibe/deepseek-v4.1-flash-1017-fast,plusvibe/deepseek-v4.1-flash-1017,plusvibe/openai/gpt-4o-mini,groq/openai/gpt-oss-120b,nvidia/nvidia/nemotron-3.5-super-vl-120b-a12b,nvidia/nvidia/nemotron-3.5-lightning-30b-a3b,gigachat/GigaChat,openrouter/nvidia/nemotron-3.5-super-vl:free,openrouter/nvidia/nemotron-3.5-lightning:free,groq/qwen/qwen3.8-27b,openrouter/openrouter/free";
const DEFAULT_RETRY_MODELS: &str = "plusvibe/deepseek-v4.1-flash-1017,plusvibe/openai/gpt-4o-mini,plusvibe/deepseek-v4.1-flash-1017-fast,groq/openai/gpt-oss-120b,nvidia/nvidia/nemotron-3.5-super-vl-120b-a12b,gigachat/GigaChat,openrouter/nvidia/nemotron-3.5-super-vl:free,openrouter/openrouter/free";

fn env_or(key: &str, fallback: &str) -> String {
    match env::var(key) {
        Ok(value) if !value.trim().is_empty() => value.trim().to_string(),
        _ => fallback.to_string(),
    }
}

fn parse_num<T: std::str::FromStr>(key: &str, fallback: T) -> T {
    env::var(key)
        .ok()
        .and_then(|value| value.trim().parse::<T>().ok())
        .unwrap_or(fallback)
}

fn parse_key_list(raw: &str) -> Vec<String> {
    let mut out = Vec::new();
    for part in raw
        .split(|c: char| c == ',' || c == ';' || c.is_whitespace())
        .map(str::trim)
        .filter(|s| !s.is_empty())
    {
        if !out.iter().any(|existing: &String| existing == part) {
            out.push(part.to_string());
        }
    }
    out
}

fn normalize_admin_path(raw: &str) -> String {
    let trimmed = raw.trim().trim_matches('/');
    if trimmed.is_empty() {
        "/admin".to_string()
    } else {
        format!("/{trimmed}")
    }
}

#[derive(Clone, Debug, Default)]
pub struct ProviderPool {
    pub pv_base: String,
    pub pv_keys: Vec<String>,
    pub groq_base: String,
    pub groq_keys: Vec<String>,
    pub openrouter_base: String,
    pub openrouter_keys: Vec<String>,
    pub nvidia_base: String,
    pub nvidia_keys: Vec<String>,
    pub gigachat_base: String,
    pub gigachat_keys: Vec<String>,
    pub gigachat_allow_paid: bool,
}

/// Разбирает строку моделей с сохранением приоритета, проверкой только бесплатных
/// моделей OpenRouter/GigaChat и поддержкой нескольких ключей на провайдера.
pub fn parse_all_routes(raw: &str, pool: &ProviderPool) -> Vec<RouteConfig> {
    let mut out: Vec<RouteConfig> = Vec::new();
    for item in raw
        .split(|c: char| c == ',' || c == ';' || c.is_whitespace())
        .map(str::trim)
        .filter(|item| !item.is_empty())
    {
        let (provider, base_url, keys, model): (&'static str, &str, &[String], &str) =
            if let Some(rest) = item.strip_prefix("groq/") {
                ("groq", &pool.groq_base, &pool.groq_keys, rest.trim())
            } else if let Some(rest) = item.strip_prefix("nvidia/") {
                ("nvidia", &pool.nvidia_base, &pool.nvidia_keys, rest.trim())
            } else if let Some(rest) = item.strip_prefix("openrouter/") {
                let m = rest.trim();
                // Жёсткий фильтр: на OpenRouter разрешаем только бесплатные `:free` или `openrouter/free`
                if !(m == "openrouter/free" || m.ends_with(":free")) {
                    continue;
                }
                (
                    "openrouter",
                    &pool.openrouter_base,
                    &pool.openrouter_keys,
                    m,
                )
            } else if let Some(rest) = item.strip_prefix("gigachat/") {
                let m = rest.trim();
                // Бесплатный тариф GigaChat API PERS — только базовая модель `GigaChat`
                if !pool.gigachat_allow_paid && !m.eq_ignore_ascii_case("gigachat") {
                    continue;
                }
                ("gigachat", &pool.gigachat_base, &pool.gigachat_keys, m)
            } else if let Some(rest) = item.strip_prefix("plusvibe/") {
                ("plusvibe", &pool.pv_base, &pool.pv_keys, rest.trim())
            } else {
                ("plusvibe", &pool.pv_base, &pool.pv_keys, item)
            };

        if model.is_empty() || keys.is_empty() {
            continue;
        }
        for (idx, api_key) in keys.iter().enumerate() {
            if api_key.is_empty() {
                continue;
            }
            let slot_id = if keys.len() > 1 {
                format!("{provider}#{}", idx + 1)
            } else {
                provider.to_string()
            };
            let duplicate = out
                .iter()
                .any(|existing| existing.slot_id == slot_id && existing.model == model);
            if duplicate {
                continue;
            }
            out.push(RouteConfig {
                provider,
                slot_id,
                base_url: base_url.to_string(),
                api_key: api_key.clone(),
                model: model.to_string(),
            });
        }
    }
    out
}

/// Упрощённый разбор маршрутов для обратной совместимости.
pub fn parse_routes(
    raw: &str,
    pv_base: &str,
    pv_key: &str,
    groq_base: &str,
    groq_key: &str,
) -> Vec<RouteConfig> {
    let pool = ProviderPool {
        pv_base: pv_base.to_string(),
        pv_keys: parse_key_list(pv_key),
        groq_base: groq_base.to_string(),
        groq_keys: parse_key_list(groq_key),
        ..Default::default()
    };
    parse_all_routes(raw, &pool)
}

fn resolve_action_secret(explicit: &str, admin: &str, export: &str, bot: &str) -> String {
    if !explicit.is_empty() { return explicit.to_string(); }
    if !admin.is_empty() || !export.is_empty() || !bot.is_empty() {
        return crate::store::sha256_hex(&format!("cdz:{admin}:{export}:{bot}"));
    }
    let mut entropy = [0u8; 32];
    getrandom::fill(&mut entropy).expect("OS randomness is required for action tokens");
    entropy.iter().map(|byte| format!("{byte:02x}")).collect()
}

impl Config {
    pub fn from_env() -> Self {
        let admin_ids = env::var("ADMIN_IDS")
            .unwrap_or_default()
            .split(|c: char| c == ',' || c == ';' || c.is_whitespace())
            .filter_map(|part| part.trim().parse::<i64>().ok())
            .collect();

        let data_dir = env::var("DATA_DIR")
            .ok()
            .filter(|value| !value.trim().is_empty())
            .map(PathBuf::from)
            .unwrap_or_else(|| PathBuf::from("data"));

        let plusvibe_key = env_or("PLUSVIBE_API_KEY", &env_or("AI_API_KEY", ""));
        let plusvibe_base = env_or("PLUSVIBE_BASE_URL", "https://gw.plusvibeapi.ru/v1")
            .trim_end_matches('/')
            .to_string();

        let groq_key = env_or("GROQ_API_KEY", "");
        let groq_base = env_or("GROQ_BASE_URL", "https://api.groq.com/openai/v1")
            .trim_end_matches('/')
            .to_string();

        let openrouter_raw = env_or("OPENROUTER_API_KEYS", &env_or("OPENROUTER_API_KEY", ""));
        let openrouter_base = env_or("OPENROUTER_BASE_URL", "https://openrouter.ai/api/v1")
            .trim_end_matches('/')
            .to_string();

        let nvidia_raw = env_or("NVIDIA_API_KEYS", &env_or("NVIDIA_API_KEY", ""));
        let nvidia_base = env_or("NVIDIA_BASE_URL", "https://integrate.api.nvidia.com/v1")
            .trim_end_matches('/')
            .to_string();

        let gigachat_raw = env_or("GIGACHAT_AUTH_KEY", "");
        let gigachat_base = env_or("GIGACHAT_BASE_URL", "https://gigachat.devices.sberbank.ru/api/v1")
            .trim_end_matches('/')
            .to_string();
        let gigachat_oauth_url = env_or(
            "GIGACHAT_OAUTH_URL",
            "https://ngw.devices.sberbank.ru:9443/api/v2/oauth",
        )
        .trim_end_matches('/')
        .to_string();
        let gigachat_scope = env_or("GIGACHAT_SCOPE", "GIGACHAT_API_PERS");
        let gigachat_allow_paid = env_or("GIGACHAT_ALLOW_PAID", "0") == "1";

        let pool = ProviderPool {
            pv_base: plusvibe_base,
            pv_keys: parse_key_list(&plusvibe_key),
            groq_base,
            groq_keys: parse_key_list(&groq_key),
            openrouter_base,
            openrouter_keys: parse_key_list(&openrouter_raw),
            nvidia_base,
            nvidia_keys: parse_key_list(&nvidia_raw),
            gigachat_base,
            gigachat_keys: parse_key_list(&gigachat_raw),
            gigachat_allow_paid,
        };

        let vision_raw = env_or("AI_VISION_MODEL", DEFAULT_VISION_MODELS);
        let solve_raw = env_or("AI_SOLVE_MODEL", DEFAULT_SOLVE_MODELS);
        let retry_raw = env_or("AI_RETRY_MODEL", DEFAULT_RETRY_MODELS);

        let vision_routes = parse_all_routes(&vision_raw, &pool);
        let mut solve_routes = parse_all_routes(&solve_raw, &pool);

        // Если задан кастомный AI_SOLVE_MODEL без Groq, добавляем быстрый Groq в конец как резерв.
        if !pool.groq_keys.is_empty() && !solve_routes.iter().any(|route| route.provider == "groq")
        {
            solve_routes.extend(parse_all_routes("groq/qwen/qwen3.8-27b", &pool));
        }

        let mut retry_routes = parse_all_routes(&retry_raw, &pool);
        for route in &solve_routes {
            if !retry_routes
                .iter()
                .any(|existing| existing.slot_id == route.slot_id && existing.model == route.model)
            {
                retry_routes.push(route.clone());
            }
        }

        let bot_token = env_or("TELEGRAM_BOT_TOKEN", "");
        let admin_token = env_or("ADMIN_TOKEN", "");
        let db_export_key = env_or("DB_EXPORT_KEY", "");
        let action_secret_env = env_or("ACTION_SECRET", "");
        let action_secret = resolve_action_secret(&action_secret_env, &admin_token, &db_export_key, &bot_token);

        Config {
            host: env_or("HOST", "127.0.0.1"),
            port: parse_num("PORT", 3000u16),
            data_dir,
            public_url: env_or("PUBLIC_URL", "https://cdzgive.click"),
            bot_token,
            bot_username: env_or("BOT_USERNAME", "")
                .trim_start_matches('@')
                .to_string(),
            admin_ids,
            admin_token,
            admin_path: normalize_admin_path(&env_or("ADMIN_PATH", "/admin")),
            db_export_key,
            action_secret,
            gigachat_oauth_url,
            gigachat_scope,
            vision_routes,
            solve_routes,
            retry_routes,
            tesseract_cmd: env_or("TESSERACT_CMD", "tesseract"),
            tesseract_lang: env_or("TESSERACT_LANG", "rus+eng"),
            provider_cooldown_secs: parse_num("PROVIDER_COOLDOWN_SECS", 45u64),
            ai_timeout_secs: parse_num("AI_TIMEOUT_SECS", 25u64),
            daily_per_ip: parse_num("DAILY_LIMIT_PER_IP", 40u32),
            daily_per_user: parse_num("DAILY_LIMIT_PER_USER", 50u32),
            max_image_bytes: parse_num("MAX_IMAGE_MB", 8usize) * 1024 * 1024,
            cache_threshold: parse_num("CACHE_THRESHOLD", 0.82f64),
        }
    }

    pub fn ai_ready(&self) -> bool {
        !self.vision_routes.is_empty() || !self.solve_routes.is_empty()
    }

    /// Упорядоченный список моделей для отображения на сайте и в диагностике.
    pub fn model_catalog(&self) -> Vec<String> {
        let mut out: Vec<String> = Vec::new();
        for route in self.solve_routes.iter().chain(self.vision_routes.iter()) {
            let label = route.catalog_label();
            if !out.contains(&label) {
                out.push(label);
            }
        }
        out
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn action_secret_is_unpredictable_without_configured_credentials() {
        let first = resolve_action_secret("", "", "", "");
        let second = resolve_action_secret("", "", "", "");
        assert_eq!(first.len(), 64);
        assert_ne!(first, second);
        assert_eq!(resolve_action_secret("explicit-secret", "", "", ""), "explicit-secret");
        assert_eq!(resolve_action_secret("", "admin-secret", "", ""), crate::store::sha256_hex("cdz:admin-secret::"));
    }
    use std::sync::Mutex;

    static ENV_LOCK: Mutex<()> = Mutex::new(());

    #[test]
    fn preserves_exact_route_priority_and_dedups() {
        let routes = parse_routes(
            "groq/qwen/qwen3.8-27b, deepseek-v4.1-flash-1017-fast, openai/gpt-4o-mini, groq/qwen/qwen3.8-27b",
            "https://gw.plusvibeapi.ru/v1",
            "pv-key",
            "https://api.groq.com/openai/v1",
            "gq-key",
        );
        assert_eq!(routes.len(), 3);
        assert_eq!(routes[0].provider, "groq");
        assert_eq!(routes[0].model, "qwen/qwen3.8-27b");
        assert_eq!(routes[1].provider, "plusvibe");
        assert_eq!(routes[1].model, "deepseek-v4.1-flash-1017-fast");
        assert_eq!(routes[2].provider, "plusvibe");
        assert_eq!(routes[2].model, "openai/gpt-4o-mini");
    }

    #[test]
    fn skips_routes_with_empty_keys() {
        let routes = parse_routes(
            "groq/qwen/qwen3.8-27b, deepseek-v4.1-flash-1017-fast",
            "https://gw.plusvibeapi.ru/v1",
            "",
            "https://api.groq.com/openai/v1",
            "gq-key",
        );
        assert_eq!(routes.len(), 1);
        assert_eq!(routes[0].provider, "groq");
    }

    #[test]
    fn supports_legacy_ai_api_key_fallback() {
        let _guard = ENV_LOCK.lock().unwrap();
        env::remove_var("PLUSVIBE_API_KEY");
        env::set_var("AI_API_KEY", "legacy-pv-key");
        env::remove_var("GROQ_API_KEY");
        env::remove_var("OPENROUTER_API_KEYS");
        env::remove_var("OPENROUTER_API_KEY");
        env::remove_var("NVIDIA_API_KEYS");
        env::remove_var("NVIDIA_API_KEY");
        env::remove_var("GIGACHAT_AUTH_KEY");
        env::remove_var("AI_SOLVE_MODEL");
        env::remove_var("AI_VISION_MODEL");

        let cfg = Config::from_env();
        assert!(cfg.ai_ready());
        assert!(!cfg.vision_routes.is_empty());
        assert_eq!(cfg.vision_routes[0].api_key, "legacy-pv-key");
        assert_eq!(cfg.solve_routes[0].provider, "plusvibe");
        assert_eq!(cfg.solve_routes[0].model, "deepseek-v4.1-flash-1017-fast");

        env::remove_var("AI_API_KEY");
    }

    #[test]
    fn openrouter_rejects_paid_models_and_expands_multiple_keys() {
        let pool = ProviderPool {
            openrouter_base: "https://openrouter.ai/api/v1".to_string(),
            openrouter_keys: vec!["sk-or-1".to_string(), "sk-or-2".to_string()],
            ..Default::default()
        };
        let routes = parse_all_routes(
            "openrouter/openai/gpt-4o, openrouter/google/gemma-4-31b-it:free, openrouter/openrouter/free",
            &pool,
        );
        assert_eq!(routes.len(), 4);
        assert_eq!(routes[0].slot_id, "openrouter#1");
        assert_eq!(routes[0].model, "google/gemma-4-31b-it:free");
        assert_eq!(routes[1].slot_id, "openrouter#2");
        assert_eq!(routes[2].model, "openrouter/free");
        assert_eq!(routes[3].slot_id, "openrouter#2");
    }

    #[test]
    fn parses_nvidia_and_gigachat_free_only() {
        let pool = ProviderPool {
            nvidia_base: "https://integrate.api.nvidia.com/v1".to_string(),
            nvidia_keys: vec!["nvapi-1".to_string()],
            gigachat_base: "https://gigachat.devices.sberbank.ru/api/v1".to_string(),
            gigachat_keys: vec!["gc-basic".to_string()],
            gigachat_allow_paid: false,
            ..Default::default()
        };
        let routes = parse_all_routes(
            "nvidia/nvidia/nemotron-3.5-super-vl-120b-a12b, gigachat/GigaChat-2-Max, gigachat/GigaChat",
            &pool,
        );
        assert_eq!(routes.len(), 2);
        assert_eq!(routes[0].provider, "nvidia");
        assert_eq!(routes[1].provider, "gigachat");
        assert_eq!(routes[1].model, "GigaChat");
    }
}
