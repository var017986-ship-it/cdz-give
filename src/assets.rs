// Bundled assets. Exact matching prevents filesystem and traversal access.
pub fn project(file: &str) -> Option<(&'static str, &'static [u8])> {
    match file {
        "fonts.css" => Some(("text/css; charset=utf-8", include_bytes!("../public/assets/fonts.css"))),
        "golostext-OFL.txt" => Some(("text/plain; charset=utf-8", include_bytes!("../public/assets/golostext-OFL.txt"))),
        "unbounded-OFL.txt" => Some(("text/plain; charset=utf-8", include_bytes!("../public/assets/unbounded-OFL.txt"))),
        "mark.svg" => Some(("image/svg+xml", include_bytes!("../public/assets/mark.svg"))),
        "golos-text-cyrillic.woff2" => Some(("font/woff2", include_bytes!("../public/assets/golos-text-cyrillic.woff2"))),
        "golos-text-latin.woff2" => Some(("font/woff2", include_bytes!("../public/assets/golos-text-latin.woff2"))),
        "unbounded-cyrillic.woff2" => Some(("font/woff2", include_bytes!("../public/assets/unbounded-cyrillic.woff2"))),
        "unbounded-latin.woff2" => Some(("font/woff2", include_bytes!("../public/assets/unbounded-latin.woff2"))),
        _ => None,
    }
}

pub fn katex(file: &str) -> Option<(&'static str, &'static [u8])> {
    match file {
        "auto-render.min.js" => Some(("text/javascript; charset=utf-8", include_bytes!("../extension/vendor/katex/auto-render.min.js"))),
        "fonts/KaTeX_AMS-Regular.woff2" => Some(("font/woff2", include_bytes!("../extension/vendor/katex/fonts/KaTeX_AMS-Regular.woff2"))),
        "fonts/KaTeX_Caligraphic-Bold.woff2" => Some(("font/woff2", include_bytes!("../extension/vendor/katex/fonts/KaTeX_Caligraphic-Bold.woff2"))),
        "fonts/KaTeX_Caligraphic-Regular.woff2" => Some(("font/woff2", include_bytes!("../extension/vendor/katex/fonts/KaTeX_Caligraphic-Regular.woff2"))),
        "fonts/KaTeX_Fraktur-Bold.woff2" => Some(("font/woff2", include_bytes!("../extension/vendor/katex/fonts/KaTeX_Fraktur-Bold.woff2"))),
        "fonts/KaTeX_Fraktur-Regular.woff2" => Some(("font/woff2", include_bytes!("../extension/vendor/katex/fonts/KaTeX_Fraktur-Regular.woff2"))),
        "fonts/KaTeX_Main-Bold.woff2" => Some(("font/woff2", include_bytes!("../extension/vendor/katex/fonts/KaTeX_Main-Bold.woff2"))),
        "fonts/KaTeX_Main-BoldItalic.woff2" => Some(("font/woff2", include_bytes!("../extension/vendor/katex/fonts/KaTeX_Main-BoldItalic.woff2"))),
        "fonts/KaTeX_Main-Italic.woff2" => Some(("font/woff2", include_bytes!("../extension/vendor/katex/fonts/KaTeX_Main-Italic.woff2"))),
        "fonts/KaTeX_Main-Regular.woff2" => Some(("font/woff2", include_bytes!("../extension/vendor/katex/fonts/KaTeX_Main-Regular.woff2"))),
        "fonts/KaTeX_Math-BoldItalic.woff2" => Some(("font/woff2", include_bytes!("../extension/vendor/katex/fonts/KaTeX_Math-BoldItalic.woff2"))),
        "fonts/KaTeX_Math-Italic.woff2" => Some(("font/woff2", include_bytes!("../extension/vendor/katex/fonts/KaTeX_Math-Italic.woff2"))),
        "fonts/KaTeX_SansSerif-Bold.woff2" => Some(("font/woff2", include_bytes!("../extension/vendor/katex/fonts/KaTeX_SansSerif-Bold.woff2"))),
        "fonts/KaTeX_SansSerif-Italic.woff2" => Some(("font/woff2", include_bytes!("../extension/vendor/katex/fonts/KaTeX_SansSerif-Italic.woff2"))),
        "fonts/KaTeX_SansSerif-Regular.woff2" => Some(("font/woff2", include_bytes!("../extension/vendor/katex/fonts/KaTeX_SansSerif-Regular.woff2"))),
        "fonts/KaTeX_Script-Regular.woff2" => Some(("font/woff2", include_bytes!("../extension/vendor/katex/fonts/KaTeX_Script-Regular.woff2"))),
        "fonts/KaTeX_Size1-Regular.woff2" => Some(("font/woff2", include_bytes!("../extension/vendor/katex/fonts/KaTeX_Size1-Regular.woff2"))),
        "fonts/KaTeX_Size2-Regular.woff2" => Some(("font/woff2", include_bytes!("../extension/vendor/katex/fonts/KaTeX_Size2-Regular.woff2"))),
        "fonts/KaTeX_Size3-Regular.woff2" => Some(("font/woff2", include_bytes!("../extension/vendor/katex/fonts/KaTeX_Size3-Regular.woff2"))),
        "fonts/KaTeX_Size4-Regular.woff2" => Some(("font/woff2", include_bytes!("../extension/vendor/katex/fonts/KaTeX_Size4-Regular.woff2"))),
        "fonts/KaTeX_Typewriter-Regular.woff2" => Some(("font/woff2", include_bytes!("../extension/vendor/katex/fonts/KaTeX_Typewriter-Regular.woff2"))),
        "katex.min.css" => Some(("text/css; charset=utf-8", include_bytes!("../extension/vendor/katex/katex.min.css"))),
        "katex.min.js" => Some(("text/javascript; charset=utf-8", include_bytes!("../extension/vendor/katex/katex.min.js"))),
        "LICENSE" => Some(("text/plain; charset=utf-8", include_bytes!("../extension/vendor/katex/LICENSE"))),
        _ => None,
    }
}
