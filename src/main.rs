mod ai;
mod assets;
mod config;
mod error;
mod matcher;
mod service;
mod store;
mod telegram;
mod web;

use std::net::SocketAddr;
use std::sync::Arc;

use tokio::net::TcpListener;

use crate::config::Config;

async fn shutdown_signal() {
    let ctrl_c = async {
        let _ = tokio::signal::ctrl_c().await;
    };

    #[cfg(unix)]
    let terminate = async {
        if let Ok(mut sigterm) =
            tokio::signal::unix::signal(tokio::signal::unix::SignalKind::terminate())
        {
            sigterm.recv().await;
        }
    };

    #[cfg(not(unix))]
    let terminate = std::future::pending::<()>();

    tokio::select! {
        _ = ctrl_c => {}
        _ = terminate => {}
    }
}

#[tokio::main]
async fn main() {
    dotenvy::dotenv().ok();

    let config = Config::from_env();
    let host = config.host.clone();
    let port = config.port;
    let bot_ready = !config.bot_token.is_empty();

    let ctx = match service::AppCtx::new(config) {
        Ok(ctx) => Arc::new(ctx),
        Err(error) => {
            eprintln!("Не удалось запустить базу ответов: {error}");
            std::process::exit(1);
        }
    };

    let stats = ctx.store.stats();
    println!(
        "База ответов: {} в кэше, {} ожидают проверки, всего {} ({})",
        stats.answers,
        stats.pending,
        stats.answers_total,
        ctx.store.location().display()
    );

    if !ctx.config.ai_ready() {
        println!("⚠️  Ключи ИИ не заданы — новые задания решать не получится, работает только кэш.");
    } else {
        let vision: Vec<String> = ctx
            .config
            .vision_routes
            .iter()
            .map(|r| r.catalog_label())
            .collect();
        let solve: Vec<String> = ctx
            .config
            .solve_routes
            .iter()
            .map(|r| r.catalog_label())
            .collect();
        println!("ИИ (vision): {}", vision.join(" → "));
        println!("ИИ (текст):  {}", solve.join(" → "));
    }
    println!(
        "OCR (Tesseract): {}",
        if ctx.ocr_ready { "готов (резерв)" } else { "не найден" }
    );
    if !bot_ready {
        println!("⚠️  TELEGRAM_BOT_TOKEN не задан — работает только сайт.");
    }

    telegram::spawn(ctx.clone());

    let app = web::build(ctx.clone());
    let addr = format!("{host}:{port}");
    let listener = match TcpListener::bind(&addr).await {
        Ok(listener) => listener,
        Err(error) => {
            eprintln!("Не удалось занять {addr}: {error}");
            std::process::exit(1);
        }
    };

    println!("Сайт: http://{addr}");
    if let Err(error) = axum::serve(
        listener,
        app.into_make_service_with_connect_info::<SocketAddr>(),
    )
    .with_graceful_shutdown(shutdown_signal())
    .await
    {
        eprintln!("Сервер остановлен: {error}");
    }

    ctx.store.checkpoint();
}
