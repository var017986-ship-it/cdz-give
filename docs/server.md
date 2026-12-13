# РешуЦДЗ — бот и сайт на Rust

Сервис для быстрого решения школьных заданий ЦДЗ/МЭШ по скриншоту и тексту. Один бинарник обслуживает сайт, SEO-страницы подтверждённых ответов, веб-админку и Telegram-бота (long polling).

## Как работает решение и база знаний

1. **Поиск и ответы из базы без лимита** — подтверждённые задания находятся в памяти за миллисекунды по хешу скриншота (`sha256`), похожей формулировке или через живой поиск на сайте (`GET /api/search`) и **не тратят** дневной лимит ИИ.
2. **Однопроходное решение скриншота** — vision-модель за **один** запрос читает условие и решает задание (~1–2 с) с поддержкой множественного выбора (`answer_indexes`) и формул (KaTeX). При недоступности vision срабатывает резервный Tesseract OCR.
3. **Пакетная загрузка и авторешение** — можно загрузить сразу несколько фото теста, обрезать или повернуть скриншот, включить авторешение при вставке (`Ctrl+V`) и скачать весь тест одним `.txt`.
4. **Запоминание только верных ответов + ручная правка** — новое решение ИИ получает статус `pending` и попадает в базу только после подтверждения («Верно — запомнить» сразу или из истории). Если ответ неверный, можно перерешать другой моделью (`POST /api/retry`) или вручную указать правильный вариант (`POST /api/correct`).
5. **Публичные SEO-страницы и PWA** — подтверждённые ответы доступны по коротким ссылкам `/q/{id}-{slug}` с `Schema.org QAPage` и автоматически попадают в `/sitemap.xml`. Сайт можно установить как PWA и отправлять в него скриншоты через системное «Поделиться».

## Запуск и сборка

Нужен Rust 1.80+.

### На Linux / Ubuntu 22.04–26.04

```bash
apt-get install -y build-essential pkg-config libssl-dev \
  tesseract-ocr tesseract-ocr-rus tesseract-ocr-eng caddy
curl --proto '=https' --tlsv1.2 -sSf https://sh.rustup.rs | sh -s -- -y
cp .env.example .env
cargo test
cargo build --release
```

Шаблоны конфигурации лежат в `deploy/cdz.service` и `deploy/Caddyfile`.

- Сайт слушает `HOST:PORT` (для работы за Caddy ставьте `HOST=127.0.0.1`, `PORT=3000`).
- На зарубежных VPS для PlusVibe используйте `PLUSVIBE_BASE_URL=https://gw.plusvibeapi.ru/v1` (адрес `plusvibeapi.ru` работает из РФ).
- База SQLite хранится в `${DATA_DIR}/answers.db` в режиме WAL.

### На Windows (GNU + MSYS2)

```powershell
$env:PATH = "C:\msys64\mingw64\bin;$env:PATH"
$env:CARGO_TARGET_DIR = "C:\rust-build\cdz"
cargo +stable-x86_64-pc-windows-gnu test
cargo +stable-x86_64-pc-windows-gnu build --release
```

## HTTP API и страницы

- `GET /healthz` — проверка живости процесса.
- `GET /api/meta` — готовность ИИ/OCR/бота и остаток дневного лимита ИИ.
- `GET /api/stats` — число подтверждённых (`answers`), ожидающих проверки (`pending`) и выданных ответов (`served`).
- `GET /api/search?q=...&subject=...` — живой поиск по подтверждённой базе и список предметов.
- `POST /api/solve` — решить текст `{ text }` или изображение `{ image, hint }` (при попадании в кэш лимит не списывается).
- `POST /api/feedback` — подтвердить или отклонить ответ `{ id, helpful }`.
- `POST /api/retry` — перерешать ответ `{ id }` другой моделью.
- `POST /api/correct` — указать правильный ответ вручную `{ id, answer, answer_indexes, explanation }`.
- `GET /api/answer/{id}/txt` — скачать ответ в текстовом файле.
- `GET /q/{id}-{slug}`, `/sitemap.xml`, `/robots.txt` — публичные SEO-страницы подтверждённых заданий.
- `GET /extension`, `/cdz-extension.zip` — страница установки и архив браузерного расширения (Manifest V3).
- `GET /admin` — веб-панель модерации и аналитики (требует `ADMIN_TOKEN`).
- Админ-API: `GET /api/admin/overview`, `GET /api/admin/recent`, `GET/POST/DELETE /api/admin/answer/{id}`, `GET /api/admin/backup` (`Authorization: Bearer ...`, `X-Admin-Token` или `?token=`).
