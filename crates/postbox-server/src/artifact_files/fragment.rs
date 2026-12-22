//! A stored page can be a fragment: `<h1>Result</h1><p>...`. A browser shows that in its 1994 defaults,
//! so a fragment that brings no style of its own gets a document around it.

const HEAD: &str = r#"<!doctype html>
<html><head><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1"><style>
:root { color-scheme: light dark; --line: color-mix(in srgb, CanvasText 16%, transparent); --tint: color-mix(in srgb, CanvasText 6%, transparent) }
body { max-width: 44rem; margin: 0 auto; padding: 2.5rem 1.5rem 4rem; background: Canvas; color: CanvasText; font: 17px/1.6 system-ui, sans-serif; overflow-wrap: break-word }
h1, h2, h3, h4 { margin: 1.8em 0 .5em; line-height: 1.2; text-wrap: balance; letter-spacing: -.015em }
h1 { font-size: 2rem } h2 { font-size: 1.4rem } h3 { font-size: 1.15rem }
body > :first-child, body > :first-child > :first-child { margin-top: 0 }
img, video, canvas, svg { max-width: 100%; height: auto }
code, pre { font: .9em/1.55 ui-monospace, monospace }
code { padding: .1em .3em; border-radius: 4px; background: var(--tint) }
pre { overflow: auto; padding: 1rem; border-radius: 10px; background: var(--tint) } pre code { padding: 0; background: none }
table { border-collapse: collapse; width: 100% } th, td { padding: .5rem .75rem .5rem 0; border-bottom: 1px solid var(--line); text-align: start; vertical-align: top }
</style></head><body>
"#;

/// The page to serve for a stored body. A body with its own document or style stays as it is.
pub fn page_of(body: String) -> String {
    let has = |tag: &str| {
        body.as_bytes().windows(tag.len()).any(|part| part.eq_ignore_ascii_case(tag.as_bytes()))
    };
    if ["<!doctype", "<html", "<head", "<body", "<style", "<link"].iter().any(|tag| has(tag)) {
        return body;
    }
    format!("{HEAD}{body}\n</body></html>\n")
}

#[cfg(test)]
mod tests {
    use super::page_of;

    #[test]
    fn a_fragment_gets_a_document_and_keeps_its_bytes() {
        let page = page_of("<h1>Result</h1><script>run()</script>".into());
        assert!(page.starts_with("<!doctype html>"));
        assert!(page.contains("<body>\n<h1>Result</h1><script>run()</script>\n</body>"));
    }

    #[test]
    fn a_page_with_its_own_document_or_style_does_not_change() {
        for own in ["<!DOCTYPE html><p>x", "<HTML><p>x", "<style>p{color:red}</style><p>x", "<p>x<LINK rel=stylesheet href=a.css>"] {
            assert_eq!(page_of(own.into()), own);
        }
    }
}
