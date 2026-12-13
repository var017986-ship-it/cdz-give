use std::collections::HashSet;
use std::hash::{Hash, Hasher};

fn collapse_bracket_summary(src: &str, prefix: &str) -> String {
    let mut out = String::with_capacity(src.len());
    let mut rest = src;
    while let Some(start) = rest.find(prefix) {
        out.push_str(&rest[..start]);
        let after = &rest[start..];
        if let Some(end) = after.find(']') {
            let bracket = &after[1..end];
            if let Some(colon) = bracket.find(':') {
                out.push('[');
                out.push_str(bracket[..colon].trim());
                out.push(']');
            } else {
                out.push('[');
                out.push_str(bracket);
                out.push(']');
            }
            rest = &after[end + 1..];
        } else {
            out.push_str(after);
            rest = "";
        }
    }
    out.push_str(rest);
    out
}

/// Очищает текст задания от служебной шапки МЭШ/01Math и отладочного дампа выпадающих списков/полей ввода.
pub fn clean_question(raw: &str) -> String {
    let mut head = raw.trim();
    for marker in ["Выпадающие списки:", "Поля для ввода ответа:"] {
        if let Some(idx) = head.find(marker) {
            head = head[..idx].trim_end();
        }
    }

    let mut lines: Vec<&str> = head
        .lines()
        .map(str::trim)
        .filter(|line| !line.is_empty())
        .collect();

    if let Some(pos) = lines.iter().take(8).position(|l| {
        let lower = l.to_lowercase();
        lower.starts_with("задание ")
            && lower["задание ".len()..]
                .chars()
                .next()
                .is_some_and(|c| c.is_ascii_digit())
    }) {
        lines.drain(..=pos);
    }

    lines.retain(|line| {
        let lower = line.to_lowercase();
        !matches!(
            lower.as_str(),
            "ав" | "ученик"
                | "отображение медиа"
                | "вы не сохранили ответ"
                | "цифровое домашнее задание"
                | "выберите подходящий вариант в выпадающем списке"
        )
    });

    let mut joined = lines.join("\n");

    // Убираем отладочный префикс 01Math вида «Задание №0 76680 DIF: 2 GRP: 1»
    if let Some(grp_idx) = joined.find("GRP:") {
        let before = &joined[..grp_idx + 4];
        if before.contains("DIF:") && grp_idx < 90 {
            let after_grp = joined[grp_idx + 4..].trim_start();
            let rest = after_grp
                .strip_prefix(|c: char| c.is_ascii_digit())
                .unwrap_or(after_grp)
                .trim_start_matches(|c: char| c.is_ascii_digit() || c == ' ' || c == '|')
                .trim_start();
            if !rest.is_empty() {
                joined = rest.to_string();
            }
        }
    }

    joined = joined
        .replace("&amp;gt;", ">")
        .replace("&amp;lt;", "<")
        .replace("&gt;", ">")
        .replace("&lt;", "<")
        .replace("\\displaystyle", "")
        .replace("\\textstyle", "")
        .replace("\\scriptstyle", "")
        .replace("\\limits", "");

    let stage1 = collapse_bracket_summary(&joined, "[Пропуск ");
    let stage2 = collapse_bracket_summary(&stage1, "[Поле ");
    let cleaned = stage2.replace("  ", " ").trim().to_string();
    if cleaned.is_empty() {
        raw.trim().to_string()
    } else {
        cleaned
    }
}

fn strip_slot_placeholders(src: &str, prefix: &str) -> String {
    let mut out = String::with_capacity(src.len());
    let mut rest = src;
    while let Some(start) = rest.find(prefix) {
        out.push_str(&rest[..start]);
        let after = &rest[start..];
        if let Some(end) = after.find(']') {
            let inner = after[prefix.len()..end].trim();
            if !inner.is_empty() && inner.chars().all(|c| c.is_ascii_digit()) {
                out.push(' ');
                rest = &after[end + 1..];
                continue;
            }
        }
        out.push_str(prefix);
        rest = &rest[start + prefix.len()..];
    }
    out.push_str(rest);
    out
}

fn read_brace_group(rest: &str) -> Option<(&str, &str)> {
    let rest = rest.trim_start();
    if !rest.starts_with('{') {
        return None;
    }
    let mut depth = 0usize;
    for (idx, ch) in rest.char_indices() {
        match ch {
            '{' => depth += 1,
            '}' => {
                depth -= 1;
                if depth == 0 {
                    return Some((&rest[1..idx], &rest[idx + 1..]));
                }
            }
            _ => {}
        }
    }
    None
}

fn expand_latex_command<F>(src: &str, cmd: &str, arity: usize, builder: F) -> String
where
    F: Fn(&[&str]) -> String,
{
    let mut out = src.to_string();
    for _ in 0..40 {
        let Some(idx) = out.find(cmd) else {
            break;
        };
        let mut cursor = &out[idx + cmd.len()..];
        let mut args: Vec<String> = Vec::with_capacity(arity);
        let mut ok = true;
        for _ in 0..arity {
            if let Some((arg, next)) = read_brace_group(cursor) {
                args.push(arg.to_string());
                cursor = next;
            } else {
                ok = false;
                break;
            }
        }
        if !ok {
            break;
        }
        let refs: Vec<&str> = args.iter().map(String::as_str).collect();
        let replacement = builder(&refs);
        out = format!("{}{}{}", &out[..idx], replacement, cursor);
    }
    out
}

/// Приводит вопрос (включая LaTeX из DOM и обычный текст с OCR) к единому каноническому виду для поиска.
pub fn canonical_for_match(raw: &str) -> String {
    let mut s = clean_question(raw);
    s = strip_slot_placeholders(&s, "[Пропуск ");
    s = strip_slot_placeholders(&s, "[Поле ");

    s = s
        .replace("\\dfrac{", "\\frac{")
        .replace("\\tfrac{", "\\frac{")
        .replace("\\leq", " <= ")
        .replace("\\le", " <= ")
        .replace('≤', " <= ")
        .replace("\\geq", " >= ")
        .replace("\\ge", " >= ")
        .replace('≥', " >= ")
        .replace("\\neq", " != ")
        .replace("\\ne", " != ")
        .replace('≠', " != ")
        .replace("\\gt", " > ")
        .replace("\\lt", " < ")
        .replace("\\cdot", " * ")
        .replace("\\times", " * ")
        .replace(['·', '×'], " * ")
        .replace('\u{2212}', "-")
        .replace("\\left", " ")
        .replace("\\right", " ")
        .replace("\\qquad", " ")
        .replace("\\quad", " ")
        .replace("\\,", " ")
        .replace("\\;", " ")
        .replace("\\!", " ")
        .replace("$$", " ")
        .replace('$', " ");

    s = expand_latex_command(&s, "\\frac", 2, |a| format!("({})/({})", a[0].trim(), a[1].trim()));
    s = expand_latex_command(&s, "\\sqrt", 1, |a| format!("sqrt({})", a[0].trim()));
    s = expand_latex_command(&s, "\\text", 1, |a| format!(" {} ", a[0].trim()));
    s = expand_latex_command(&s, "\\mathrm", 1, |a| format!(" {} ", a[0].trim()));
    s = expand_latex_command(&s, "\\mathbf", 1, |a| format!(" {} ", a[0].trim()));

    s.split_whitespace().collect::<Vec<_>>().join(" ")
}

/// Базовая нормализация текста: нижний регистр, ё→е, пунктуация и переносы схлопываются в пробелы.
pub fn normalize(text: &str) -> String {
    let mut out = String::with_capacity(text.len());
    let mut pending_space = false;

    for ch in text.chars() {
        let lower = ch.to_lowercase().next().unwrap_or(ch);
        let ch = match lower {
            'ё' => 'е',
            _ => lower,
        };
        if ch.is_alphanumeric() {
            if pending_space && !out.is_empty() {
                out.push(' ');
            }
            pending_space = false;
            out.push(ch);
        } else {
            pending_space = true;
        }
    }
    out.trim().to_string()
}

fn is_cyrillic(c: char) -> bool {
    ('\u{0400}'..='\u{04FF}').contains(&c)
}

fn prev_non_space(chars: &[char], idx: usize) -> Option<char> {
    let mut i = idx;
    while i > 0 {
        i -= 1;
        if !chars[i].is_whitespace() {
            return Some(chars[i]);
        }
    }
    None
}

fn next_non_space(chars: &[char], idx: usize) -> Option<char> {
    for &c in &chars[idx + 1..] {
        if !c.is_whitespace() {
            return Some(c);
        }
    }
    None
}

fn is_math_op_char(c: char) -> bool {
    matches!(c, '<' | '>' | '=' | '+' | '*' | '/' | '^')
}

fn is_math_minus(chars: &[char], idx: usize) -> bool {
    let prev = prev_non_space(chars, idx);
    let next = next_non_space(chars, idx);
    if prev.is_some_and(is_cyrillic) && next.is_some_and(is_cyrillic) {
        return false;
    }
    if next.is_some_and(|c| c.is_ascii_digit() || c == '(') {
        return true;
    }
    if next.is_some_and(|c| c.is_ascii_alphabetic())
        && prev.is_some_and(|c| {
            c.is_ascii_alphanumeric() || c == ')' || c == '(' || is_math_op_char(c) || c == ':'
        })
    {
        return true;
    }
    false
}

/// Нормализация для поиска дубликатов: сохраняет математические операторы и разделяет формулы одинаково для DOM и OCR.
pub fn normalize_for_match(raw: &str) -> String {
    let canon = canonical_for_match(raw);
    let chars: Vec<char> = canon
        .chars()
        .flat_map(|ch| ch.to_lowercase())
        .map(|ch| if ch == 'ё' { 'е' } else { ch })
        .collect();

    let mut tokens: Vec<String> = Vec::new();
    let mut i = 0;
    while i < chars.len() {
        let ch = chars[i];
        if ch.is_alphanumeric() {
            let start = i;
            while i < chars.len() && chars[i].is_alphanumeric() {
                i += 1;
            }
            tokens.push(chars[start..i].iter().collect());
            continue;
        }
        if i + 1 < chars.len() {
            let pair = (chars[i], chars[i + 1]);
            if matches!(pair, ('<', '=') | ('>', '=') | ('!', '=')) {
                tokens.push(format!("{}{}", pair.0, pair.1));
                i += 2;
                continue;
            }
        }
        if is_math_op_char(ch) {
            tokens.push(ch.to_string());
            i += 1;
            continue;
        }
        if ch == '-' && is_math_minus(&chars, i) {
            tokens.push("-".to_string());
            i += 1;
            continue;
        }
        i += 1;
    }

    tokens.join(" ")
}

#[derive(Clone, Debug, PartialEq, Eq)]
enum TokKind {
    Num,
    Op,
    Var,
    Word,
}

struct MathTok {
    kind: TokKind,
    text: String,
    start: usize,
    end: usize,
}

fn is_instruction_count_verb(word: &str) -> bool {
    matches!(word, "выберите" | "укажите" | "отметьте" | "найдите")
}

fn is_instruction_count_noun(word: &str) -> bool {
    word.starts_with("правильн")
        || word.starts_with("верн")
        || word.starts_with("вариант")
        || word.starts_with("ответ")
        || word.starts_with("утвержден")
}

fn is_math_function_word(word: &str) -> bool {
    matches!(
        word,
        "sqrt" | "sin" | "cos" | "tg" | "ctg" | "log" | "ln" | "lg" | "abs"
    )
}

/// Извлекает точную последовательность чисел, операторов и переменных задачи.
/// Пустой вектор означает, что задача не содержит однозначной математической сигнатуры.
pub fn math_signature(raw: &str) -> Vec<String> {
    let canon = canonical_for_match(raw);
    let chars: Vec<char> = canon
        .chars()
        .flat_map(|ch| ch.to_lowercase())
        .map(|ch| if ch == 'ё' { 'е' } else { ch })
        .collect();

    let mut toks: Vec<MathTok> = Vec::new();
    let mut i = 0;
    while i < chars.len() {
        let ch = chars[i];
        if ch.is_ascii_digit() {
            let start = i;
            let mut buf = String::new();
            while i < chars.len() && chars[i].is_ascii_digit() {
                buf.push(chars[i]);
                i += 1;
            }
            if i + 1 < chars.len()
                && (chars[i] == '.' || chars[i] == ',')
                && chars[i + 1].is_ascii_digit()
            {
                buf.push('.');
                i += 1;
                while i < chars.len() && chars[i].is_ascii_digit() {
                    buf.push(chars[i]);
                    i += 1;
                }
            }
            toks.push(MathTok {
                kind: TokKind::Num,
                text: buf,
                start,
                end: i,
            });
            continue;
        }
        if ch.is_alphabetic() {
            let start = i;
            while i < chars.len() && chars[i].is_alphabetic() {
                i += 1;
            }
            let word: String = chars[start..i].iter().collect();
            let kind = if is_math_function_word(&word) {
                TokKind::Op
            } else if word.len() <= 2 && word.chars().all(|c| c.is_ascii_lowercase()) {
                TokKind::Var
            } else {
                TokKind::Word
            };
            toks.push(MathTok {
                kind,
                text: word,
                start,
                end: i,
            });
            continue;
        }
        if i + 1 < chars.len() {
            let pair = (chars[i], chars[i + 1]);
            if matches!(pair, ('<', '=') | ('>', '=') | ('!', '=')) {
                toks.push(MathTok {
                    kind: TokKind::Op,
                    text: format!("{}{}", pair.0, pair.1),
                    start: i,
                    end: i + 2,
                });
                i += 2;
                continue;
            }
        }
        if is_math_op_char(ch) {
            toks.push(MathTok {
                kind: TokKind::Op,
                text: ch.to_string(),
                start: i,
                end: i + 1,
            });
            i += 1;
            continue;
        }
        if ch == '-' && is_math_minus(&chars, i) {
            toks.push(MathTok {
                kind: TokKind::Op,
                text: "-".to_string(),
                start: i,
                end: i + 1,
            });
            i += 1;
            continue;
        }
        i += 1;
    }

    let mut sig: Vec<String> = Vec::new();
    let mut op_count = 0usize;
    let mut num_count = 0usize;
    let mut has_long_or_decimal_num = false;

    for idx in 0..toks.len() {
        let tok = &toks[idx];
        match tok.kind {
            TokKind::Word => {}
            TokKind::Op => {
                op_count += 1;
                sig.push(tok.text.clone());
            }
            TokKind::Num => {
                let is_instr_num = tok.text.len() == 1
                    && idx > 0
                    && idx + 1 < toks.len()
                    && toks[idx - 1].kind == TokKind::Word
                    && toks[idx + 1].kind == TokKind::Word
                    && is_instruction_count_verb(&toks[idx - 1].text)
                    && is_instruction_count_noun(&toks[idx + 1].text);
                if is_instr_num {
                    continue;
                }
                num_count += 1;
                if tok.text.len() >= 2 || tok.text.contains('.') {
                    has_long_or_decimal_num = true;
                }
                sig.push(tok.text.clone());
            }
            TokKind::Var => {
                let prev_is_op = idx > 0 && toks[idx - 1].kind == TokKind::Op;
                let next_is_op = idx + 1 < toks.len() && toks[idx + 1].kind == TokKind::Op;
                let attached_to_prev_num =
                    idx > 0 && toks[idx - 1].kind == TokKind::Num && toks[idx - 1].end == tok.start;
                if prev_is_op || next_is_op || attached_to_prev_num {
                    sig.push(tok.text.clone());
                }
            }
        }
    }

    if op_count >= 1 || num_count >= 2 || has_long_or_decimal_num {
        sig
    } else {
        Vec::new()
    }
}

/// Триграммы с хешами: сравнение формулировок за счёт пересечения множеств.
pub fn grams(norm: &str) -> HashSet<u64> {
    let chars: Vec<char> = norm.chars().collect();
    if chars.len() < 3 {
        return HashSet::new();
    }
    let mut padded: Vec<char> = Vec::with_capacity(chars.len() + 4);
    padded.push(' ');
    padded.push(' ');
    padded.extend(chars.iter().copied());
    padded.push(' ');
    padded.push(' ');

    let mut set = HashSet::with_capacity(padded.len());
    for window in padded.windows(3) {
        let mut hasher = std::collections::hash_map::DefaultHasher::new();
        window.hash(&mut hasher);
        set.insert(hasher.finish());
    }
    set
}

pub fn tokens(norm: &str) -> HashSet<String> {
    norm.split(' ')
        .filter(|token| !token.is_empty())
        .map(str::to_string)
        .collect()
}

/// Строка похожа на вариант ответа: "- ...", "1)", "1.", "а)".
pub fn is_option_line(line: &str) -> bool {
    let trimmed = line.trim_start();
    if trimmed.starts_with("- ")
        || trimmed.starts_with("— ")
        || trimmed.starts_with("• ")
    {
        return true;
    }
    let mut chars = trimmed.chars();
    let Some(first) = chars.next() else {
        return false;
    };
    if first.is_ascii_digit() {
        return trimmed.chars().take(4).any(|ch| ch == ')' || ch == '.');
    }
    if first.is_alphabetic() {
        return matches!(chars.next(), Some(')') | Some('.'));
    }
    false
}

pub fn strip_option_prefix(line: &str) -> String {
    let trimmed = line.trim_start();
    for prefix in ["- ", "— ", "• "] {
        if let Some(rest) = trimmed.strip_prefix(prefix) {
            return rest.trim().to_string();
        }
    }
    // "1)" / "1." / "а)" / "а." — метка не длиннее 4 символов.
    if let Some(end) = trimmed
        .char_indices()
        .take(4)
        .find(|(_, ch)| *ch == ')' || *ch == '.')
        .map(|(index, ch)| index + ch.len_utf8())
    {
        return trimmed[end..].trim().to_string();
    }
    trimmed.to_string()
}

/// Разделяет свободный текст на условие и варианты ответа.
/// Разбирает вариант, когда все ответы записаны в одну строку:
/// «1) 54  2) 56  3) 64».
fn split_inline_options(text: &str) -> Option<(String, Vec<String>)> {
    let chars: Vec<(usize, char)> = text.char_indices().collect();
    let mut markers: Vec<(usize, usize)> = Vec::new();
    let mut index = 0;

    while index < chars.len() {
        let (byte, ch) = chars[index];
        let boundary = index == 0
            || chars[index - 1].1.is_whitespace()
            || chars[index - 1].1 == ':'
            || chars[index - 1].1 == ';';
        if boundary && ch.is_ascii_digit() {
            let mut end = index;
            while end < chars.len() && chars[end].1.is_ascii_digit() {
                end += 1;
            }
            if end < chars.len() && (chars[end].1 == ')' || chars[end].1 == '.') && end > index {
                markers.push((byte, chars[end].0 + chars[end].1.len_utf8()));
                index = end + 1;
                continue;
            }
        }
        index += 1;
    }

    if markers.len() < 2 {
        return None;
    }

    let stem = text[..markers[0].0]
        .trim()
        .trim_end_matches([':', ';', '—', '-'])
        .trim()
        .to_string();

    let mut options = Vec::new();
    for (position, (_, end)) in markers.iter().enumerate() {
        let from = *end;
        let to = markers
            .get(position + 1)
            .map(|marker| marker.0)
            .unwrap_or(text.len());
        let value = text[from..to]
            .trim()
            .trim_end_matches([',', ';'])
            .trim()
            .to_string();
        if !value.is_empty() {
            options.push(value);
        }
    }

    options.truncate(12);
    if options.is_empty() {
        return None;
    }

    let stem = if stem.is_empty() {
        text.trim().to_string()
    } else {
        stem
    };
    Some((stem, options))
}

pub fn split_question_options(text: &str) -> (String, Vec<String>) {
    let lines: Vec<&str> = text
        .lines()
        .map(str::trim)
        .filter(|line| !line.is_empty())
        .collect();

    let mut option_indexes = Vec::new();
    let mut options = Vec::new();
    for (index, line) in lines.iter().enumerate() {
        if is_option_line(line) {
            let value = strip_option_prefix(line);
            if !value.is_empty() {
                option_indexes.push(index);
                options.push(value);
            }
        }
    }

    if options.len() < 2 {
        if let Some(inline) = split_inline_options(text) {
            return inline;
        }
        return (text.trim().to_string(), Vec::new());
    }

    options.truncate(12);
    let stem = lines
        .iter()
        .enumerate()
        .filter(|(index, _)| !option_indexes.contains(index))
        .map(|(_, line)| *line)
        .collect::<Vec<_>>()
        .join("\n");

    if stem.trim().is_empty() {
        (text.trim().to_string(), options)
    } else {
        (stem, options)
    }
}

fn dice(a: &HashSet<u64>, b: &HashSet<u64>) -> f64 {
    if a.is_empty() || b.is_empty() {
        return 0.0;
    }
    let (small, large) = if a.len() <= b.len() { (a, b) } else { (b, a) };
    let shared = small.iter().filter(|gram| large.contains(*gram)).count();
    (2.0 * shared as f64) / (a.len() + b.len()) as f64
}

fn jaccard(a: &HashSet<String>, b: &HashSet<String>) -> f64 {
    if a.is_empty() || b.is_empty() {
        return 0.0;
    }
    let (small, large) = if a.len() <= b.len() { (a, b) } else { (b, a) };
    let shared = small.iter().filter(|token| large.contains(token.as_str())).count();
    shared as f64 / (a.len() + b.len() - shared) as f64
}

/// Итоговая похожесть 0..1: 65% триграммы + 35% слова.
pub fn score(
    entry_grams: &HashSet<u64>,
    entry_tokens: &HashSet<String>,
    entry_len: usize,
    query_grams: &HashSet<u64>,
    query_tokens: &HashSet<String>,
    query_len: usize,
) -> f64 {
    if entry_len == 0 || query_len == 0 {
        return 0.0;
    }
    let shorter = entry_len.min(query_len) as f64;
    let longer = entry_len.max(query_len) as f64;
    if shorter / longer < 0.55 {
        return 0.0;
    }
    0.65 * dice(entry_grams, query_grams) + 0.35 * jaccard(entry_tokens, query_tokens)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn normalizes_text() {
        assert_eq!(
            normalize("Всё, что окружало Сергея Есенина — и...\n«жизнь»"),
            "все что окружало сергея есенина и жизнь"
        );
    }

    #[test]
    fn similar_questions_score_high() {
        let a = normalize("Укажите правильное объяснение постановки запятой или её отсутствия перед союзом И");
        let b = normalize("Укажите правильное объяснение постановки запятой или ее отсутствия перед союзом и");
        let s = score(&grams(&a), &tokens(&a), a.chars().count(), &grams(&b), &tokens(&b), b.chars().count());
        assert!(s > 0.95, "score = {s}");
    }

    #[test]
    fn different_questions_score_low() {
        let a = normalize("Решите уравнение 2x + 5 = 13");
        let b = normalize("Какой газ преобладает в атмосфере Земли");
        let s = score(&grams(&a), &tokens(&a), a.chars().count(), &grams(&b), &tokens(&b), b.chars().count());
        assert!(s < 0.4, "score = {s}");
    }

    #[test]
    fn keeps_dropdown_blanks_without_splitting_options() {
        let text = "Лимфатические узлы функционируют как [Пропуск 1: биологические | химические] фильтры: они задерживают попавшие в лимфу [Пропуск 2: бактерии | эритроциты].\n\nВыпадающие списки:\nПропуск 1: биологические | химические\nПропуск 2: бактерии | эритроциты";
        let (stem, options) = split_question_options(text);
        assert!(options.is_empty(), "dropdown summary must not be split into options: {options:?}");
        assert_eq!(stem, text);
    }

    #[test]
    fn math_01math_dom_and_vision_ocr_share_signature_and_score() {
        let dom = "Задание №0 76680 DIF: 2 GRP: 1 Решите неравенство: $\\displaystyle 10a+9&gt;7a+4$ Решите неравенство: $\\displaystyle 31b+14&gt;47b+9$ $\\displaystyle a$ [Пропуск 1: > | <] [Поле 1] $\\displaystyle b$ [Пропуск 2: > | <] [Поле 2]\n\nВыпадающие списки:\nПропуск 1: > | <\nПропуск 2: > | <\n\nПоля для ввода ответа: Поле 1, Поле 2";
        let ocr = "Решите неравенство: 10a + 9 > 7a + 4\nРешите неравенство: 31b + 14 > 47b + 9";

        assert_eq!(math_signature(dom), math_signature(ocr));
        assert!(!math_signature(dom).is_empty());

        let na = normalize_for_match(dom);
        let nb = normalize_for_match(ocr);
        let s = score(
            &grams(&na),
            &tokens(&na),
            na.chars().count(),
            &grams(&nb),
            &tokens(&nb),
            nb.chars().count(),
        );
        assert!(s >= 0.88, "score = {s}, na={na:?}, nb={nb:?}");
    }

    #[test]
    fn math_signature_changes_on_any_digit_or_operator_diff() {
        let base = "Решите неравенство: 10a + 9 > 7a + 4\nРешите неравенство: 31b + 14 > 47b + 9";
        let diff_digit = "Решите неравенство: 10a + 9 > 7a + 5\nРешите неравенство: 31b + 14 > 47b + 9";
        let diff_sign = "Решите неравенство: 10a + 9 < 7a + 4\nРешите неравенство: 31b + 14 > 47b + 9";
        let diff_minus = "Решите неравенство: 10a - 9 > 7a + 4\nРешите неравенство: 31b + 14 > 47b + 9";

        assert_ne!(math_signature(base), math_signature(diff_digit));
        assert_ne!(math_signature(base), math_signature(diff_sign));
        assert_ne!(math_signature(base), math_signature(diff_minus));
    }

    #[test]
    fn prose_instruction_count_allows_fuzzy_match() {
        let q_num = "Выберите 3 правильных ответа. Лимфатическая система человека представлена следующими компонентами:";
        let q_word = "Выберите три правильных ответа. Лимфатическая система человека представлена следующими компонентами";

        assert!(math_signature(q_num).is_empty(), "sig={:?}", math_signature(q_num));
        assert!(math_signature(q_word).is_empty());

        let na = normalize_for_match(q_num);
        let nb = normalize_for_match(q_word);
        let s = score(
            &grams(&na),
            &tokens(&na),
            na.chars().count(),
            &grams(&nb),
            &tokens(&nb),
            nb.chars().count(),
        );
        assert!(s > 0.88, "score = {s}");
    }

    #[test]
    fn latex_frac_matches_plain_slash_fraction() {
        let tex = r"Вычислите значение выражения $\frac{5}{3} + 2$";
        let plain = "Вычислите значение выражения 5/3 + 2";
        assert_eq!(normalize_for_match(tex), normalize_for_match(plain));
        assert_eq!(math_signature(tex), math_signature(plain));
    }
}
