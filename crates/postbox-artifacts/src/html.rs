//! Presentation HTML for a scriptless, networkless iframe. Never insert this into the host DOM.
//! The Markdown renderer deliberately has a different, much smaller allowlist.

use std::borrow::Cow;
use std::sync::LazyLock;

use ammonia::Builder;
use base64::{Engine, engine::general_purpose::STANDARD};
use cssparser::{ParseError, Parser, SourcePosition, Token};
use scraper::{ElementRef, Html};

use crate::markdown::escape_html;
use crate::media::is_safe_data_image;

const HTML: &str = "a abbr address article aside b bdi bdo blockquote br button caption cite code col
    colgroup data datalist dd del details dfn div dl dt em fieldset figcaption figure footer form h1
    h2 h3 h4 h5 h6 header hgroup hr i img input ins kbd label legend li main mark menu meter nav ol
    optgroup option output p picture pre progress q rp rt ruby s samp section select small span strong
    sub summary sup table tbody td textarea tfoot th thead time tr u ul var wbr";
const SVG: &str = "svg title desc g defs symbol use image path rect circle ellipse line polyline
    polygon text tspan textPath linearGradient radialGradient stop pattern marker mask clipPath filter
    feBlend feColorMatrix feComposite feDropShadow feFlood feGaussianBlur feMerge feMergeNode feOffset";
const PAINT: &str = "viewBox preserveAspectRatio x y x1 x2 y1 y2 cx cy r rx ry dx dy fx fy fr d
    points pathLength transform transform-origin fill fill-opacity fill-rule stroke stroke-width
    stroke-opacity stroke-dasharray stroke-dashoffset stroke-linecap stroke-linejoin stroke-miterlimit
    opacity color vector-effect shape-rendering text-anchor textLength lengthAdjust dominant-baseline
    visibility display pointer-events paint-order text-rendering image-rendering text-decoration
    color-interpolation color-interpolation-filters font-stretch font-variant writing-mode mask-type
    alignment-baseline baseline-shift font-size font-family font-style font-weight letter-spacing
    word-spacing startOffset rotate gradientUnits gradientTransform spreadMethod offset stop-color
    stop-opacity patternUnits patternContentUnits patternTransform clip-path clip-rule clipPathUnits
    mask maskUnits maskContentUnits marker-start marker-mid marker-end markerWidth markerHeight
    markerUnits refX refY orient filter filterUnits primitiveUnits in in2 result stdDeviation
    flood-color flood-opacity mode operator values type";
const CONTROLS: &str = "type name for value checked disabled placeholder readonly required selected
    multiple open list label min max step low high optimum maxlength minlength rows cols size wrap";
const COMMON: &str = "id class style lang dir role title hidden tabindex width height";
const BLOCKED: &str =
    "script iframe object embed base meta link foreignObject template noscript applet math";

// Match the data image limit so embedded font data URIs stay bounded too.
const MAX_DATA_FONT_BYTES: usize = 2 * 1024 * 1024;

fn is_safe_data_font(raw: &str) -> bool {
    if raw.len() > MAX_DATA_FONT_BYTES {
        return false;
    }
    let Some((header, payload)) = raw.split_once(',') else {
        return false;
    };
    let supported = [
        "data:font/woff2;base64",
        "data:font/woff;base64",
        "data:font/ttf;base64",
        "data:font/otf;base64",
    ]
    .iter()
    .any(|mime| header.eq_ignore_ascii_case(mime));
    supported && !payload.is_empty() && STANDARD.decode(payload).is_ok()
}

fn css_url(url: &str) -> bool {
    url.starts_with('#') || is_safe_data_image(url) || is_safe_data_font(url)
}

fn is_url_taking_function(name: &str) -> bool {
    ["image-set", "-webkit-image-set", "src", "image"]
        .iter()
        .any(|n| name.eq_ignore_ascii_case(n))
}

fn is_css_substitution_function(name: &str) -> bool {
    name.starts_with("--")
        || ["var", "env", "attr", "inherit", "if"]
            .iter()
            .any(|n| name.eq_ignore_ascii_case(n))
}

// CSS escapes, comments, quoted URLs and nested functions need a tokenizer, not a regex.
// Copy the author's exact source between redactions. Insert a space so tokens cannot join.
fn filter_tokens<'i>(
    input: &mut Parser<'i>,
    depth: u8,
    strings_are_urls: bool,
    out: &mut String,
    copied: &mut SourcePosition,
) -> Result<(), ParseError<()>> {
    if depth > 32 {
        return Err(ParseError::custom(()));
    }
    loop {
        let start = input.state();
        let Ok(token) = input.next_including_whitespace_and_comments() else {
            break;
        };
        match token {
            Token::AtKeyword(name) if name.eq_ignore_ascii_case("import") => {
                while let Ok(t) = input.next() {
                    if matches!(t, Token::Semicolon) {
                        break;
                    }
                }
            }
            Token::UnquotedUrl(url) if !css_url(url) => {}
            Token::QuotedString(url) if strings_are_urls && !css_url(url) => {}
            Token::BadUrl(_) => {}
            Token::Function(name) if name.eq_ignore_ascii_case("url") => {
                input.reset(&start);
                if input.expect_url().is_ok_and(|url| css_url(&url)) {
                    continue;
                }
            }
            Token::Function(name)
                if name.eq_ignore_ascii_case("expression")
                    || (strings_are_urls && is_css_substitution_function(name)) =>
            {
                input.parse_nested_block(|nested| {
                    while nested.next().is_ok() {}
                    Ok(())
                })?;
            }
            Token::Function(_)
            | Token::ParenthesisBlock
            | Token::CurlyBracketBlock
            | Token::SquareBracketBlock => {
                // These functions can use a quoted string without an explicit url().
                // Propagate `strings_are_urls` so nested functions or blocks cannot reset it.
                let urls = strings_are_urls
                    || matches!(token, Token::Function(name) if is_url_taking_function(name));
                input.parse_nested_block(|nested| {
                    filter_tokens(nested, depth + 1, urls, out, copied)
                })?;
                continue;
            }
            _ => continue,
        }
        out.push_str(input.slice(*copied..start.position()));
        out.push(' ');
        *copied = input.position();
    }
    Ok(())
}

fn filter_css(source: &str) -> String {
    let mut input = Parser::new(source);
    let mut out = String::new();
    let mut copied = input.position();
    if filter_tokens(&mut input, 0, false, &mut out, &mut copied).is_err() {
        return String::new(); // Reject excessive nesting without recursing on untrusted input.
    }
    out.push_str(input.slice_from(copied));
    out
}

fn attribute<'a>(tag: &str, name: &str, value: &'a str) -> Option<Cow<'a, str>> {
    match name {
        "href" if value.starts_with('#') || (tag == "image" && is_safe_data_image(value)) => {}
        "src" if tag == "img" && is_safe_data_image(value) => {}
        "src" | "href" => return None,
        "style" | "fill" | "stroke" | "clip-path" | "mask" | "filter" | "marker-start"
        | "marker-mid" | "marker-end" => {
            return Some(Cow::Owned(filter_css(value)));
        }
        // Prefix allowlists must not accept arbitrary punctuation in attribute names.
        _ if !name
            .bytes()
            .all(|b| b.is_ascii_alphanumeric() || matches!(b, b'-' | b'_' | b'.' | b':')) =>
        {
            return None;
        }
        _ => {}
    }
    Some(Cow::Borrowed(value))
}

static BODY: LazyLock<Builder<'static>> = LazyLock::new(|| {
    let mut builder = Builder::empty();
    builder
        .tags(
            HTML.split_whitespace()
                .chain(SVG.split_whitespace())
                .collect(),
        )
        .clean_content_tags(BLOCKED.split_whitespace().chain(["style"]).collect())
        // Builder::empty clears tags but otherwise retains the default attribute rules.
        .tag_attributes(Default::default())
        .generic_attributes(COMMON.split_whitespace().collect())
        .generic_attribute_prefixes(["aria-", "data-"].into())
        .url_schemes(["data"].into())
        .link_rel(None)
        .attribute_filter(attribute);
    for tag in SVG.split_whitespace() {
        builder.add_tag_attributes(tag, PAINT.split_whitespace());
    }
    for tag in [
        "a",
        "use",
        "image",
        "textPath",
        "linearGradient",
        "radialGradient",
        "pattern",
    ] {
        builder.add_tag_attributes(tag, ["href"]);
    }
    for tag in [
        "input", "select", "option", "optgroup", "label", "textarea", "button", "fieldset",
        "output", "progress", "meter", "details",
    ] {
        builder.add_tag_attributes(tag, CONTROLS.split_whitespace());
    }
    builder.add_tag_attributes("img", ["src", "alt"]);
    for tag in ["th", "td", "col", "colgroup"] {
        builder.add_tag_attributes(tag, ["rowspan", "colspan", "span", "scope", "headers"]);
    }
    builder.add_tag_attributes("ol", ["start", "reversed", "type"]);
    builder.add_tag_attributes("li", ["value"]);
    builder.add_tag_attributes("time", ["datetime"]);
    builder
});

// Ammonia parses fragments, so handle document metadata and wrapper attributes separately.
fn attributes(element: ElementRef<'_>) -> String {
    let mut attrs = String::new();
    let tag = element.value().name();
    for (name, value) in element.value().attrs() {
        if (COMMON.split_whitespace().any(|key| name == key)
            || name.starts_with("aria-")
            || name.starts_with("data-")
            || (tag == "style" && name == "media"))
            && let Some(value) = attribute(tag, name, value)
        {
            attrs.push_str(&format!(" {name}=\"{}\"", escape_html(&value)));
        }
    }
    attrs
}

/// Retain author styles, presentation SVG and native controls, never executable content.
pub fn sanitize_document(source: &str) -> String {
    let mut doc = Html::parse_document(source);
    // Do not promote styles or titles from discarded subtrees into the new head.
    let rejected: Vec<_> = doc
        .tree
        .nodes()
        .filter_map(ElementRef::wrap)
        .filter(|n| {
            BLOCKED
                .split_whitespace()
                .any(|name| name.eq_ignore_ascii_case(n.value().name()))
        })
        .map(|n| n.id())
        .collect();
    for id in rejected {
        doc.tree.get_mut(id).expect("parsed element").detach();
    }
    let mut title = String::new();
    let mut styles = String::new();
    let mut metadata = Vec::new();
    for element in doc.root_element().descendent_elements() {
        match element.value().name() {
            "title" if element.value().name.ns.as_str() == "http://www.w3.org/1999/xhtml" => {
                if title.is_empty() {
                    let text = element.text().collect::<String>();
                    title = format!("<title>{}</title>", escape_html(text.trim()));
                }
            }
            "style" => {
                // SVG style can have child elements and decoded '<' characters. Only
                // take direct text once and never promote an HTML end tag into the head.
                let text = element
                    .children()
                    .filter_map(|child| child.value().as_text())
                    .map(|node| node.text.as_ref())
                    .collect::<String>();
                let css = filter_css(&text);
                if !css.to_ascii_lowercase().contains("</style") {
                    styles.push_str(&format!("<style{}>{css}</style>", attributes(element)));
                }
            }
            _ => continue,
        }
        metadata.push(element.id());
    }
    for id in metadata {
        doc.tree.get_mut(id).expect("parsed metadata").detach();
    }
    let root = doc.root_element();
    let Some(body) = root.child_elements().find(|e| e.value().name() == "body") else {
        return String::new(); // Frameset documents have no displayable body.
    };
    let content = BODY.clean(&body.inner_html()).to_string();
    let html_attrs = attributes(root);
    let body_attrs = attributes(body);
    let full_page = doc.tree.root().children().any(|n| n.value().is_doctype())
        || !html_attrs.is_empty()
        || !body_attrs.is_empty()
        || !title.is_empty()
        || !styles.is_empty()
        || ["<html", "<head>", "<body>"].iter().any(|p| {
            source
                .trim_start()
                .get(..p.len())
                .is_some_and(|s| s.eq_ignore_ascii_case(p))
        });
    if !full_page {
        return content;
    }
    format!(
        "<!DOCTYPE html><html{html_attrs}><head>{title}{styles}</head><body{body_attrs}>{content}</body></html>"
    )
}
