use postbox_artifacts::html::sanitize_document;

#[test]
fn keeps_the_authors_layout_styles_svg_and_controls() {
    let source = r##"<!doctype html><html lang="fr" class="day"><head>
      <title>North &amp; South</title><style media="screen">
      :root { --ink: #123; } #pin:checked + label { color: var(--ink) }
      @media (width < 40em) { nav > a { display: block } }
      </style></head><body id="demo" style="margin:0">
      <header><nav><a href="#plan">Go</a></nav></header>
      <main id="plan" role="region" aria-labelledby="pin" data-tab="1">
        <section><article><aside><figure><svg viewBox="0 0 20 20" width="20" height="20">
          <defs><linearGradient id="fade"><stop offset="0" stop-color="red"/></linearGradient></defs>
          <g transform="translate(2,2)"><path id="dot" d="M0 0L4 4" stroke-width="2" fill="url(#fade)"/></g>
          <use xlink:href="#dot"/><use href="#dot"/><circle cx="2" cy="3" r="1" visibility="hidden"/>
        </svg><figcaption>Route</figcaption></figure></aside></article></section>
        <details open><summary>Preferences</summary><fieldset><legend>Show</legend>
        <input type="checkbox" id="pin" name="pin" value="yes" checked><label for="pin">Pin</label>
        <select disabled><option selected>One</option></select><textarea placeholder="Notes"></textarea>
        <button type="button">Save</button><output>OK</output><progress max="10"></progress><meter></meter>
        </fieldset></details></main><footer>Done</footer></body></html>"##;
    let html = sanitize_document(source);
    for needle in [
        "<!DOCTYPE html>",
        "lang=\"fr\"",
        "class=\"day\"",
        "<head><title>North &amp; South</title>",
        "<style media=\"screen\">",
        "#pin:checked + label { color: var(--ink) }",
        "@media (width < 40em)",
        "<body",
        "style=\"margin:0\"",
        "<header>",
        "<nav>",
        "href=\"#plan\"",
        "<main",
        "role=\"region\"",
        "aria-labelledby=\"pin\"",
        "data-tab=\"1\"",
        "<section>",
        "<article>",
        "<aside>",
        "<figure>",
        "<figcaption>",
        "<svg",
        "viewBox=\"0 0 20 20\"",
        "width=\"20\"",
        "height=\"20\"",
        "<defs>",
        "<linearGradient",
        "<stop",
        "stop-color=\"red\"",
        "<g transform=",
        "<path",
        "d=\"M0 0L4 4\"",
        "stroke-width=\"2\"",
        "fill=\"url(#fade)\"",
        "<use xlink:href=\"#dot\"",
        "<use href=\"#dot\"",
        "<circle",
        "visibility=\"hidden\"",
        "<details open",
        "<summary>",
        "<fieldset>",
        "<legend>",
        "<input",
        "type=\"checkbox\"",
        "id=\"pin\"",
        "name=\"pin\"",
        "value=\"yes\"",
        " checked",
        "<label for=\"pin\"",
        "<select disabled",
        "<option selected",
        "<textarea placeholder=",
        "<button type=",
        "<output>",
        "<progress",
        "<meter>",
        "<footer>",
    ] {
        assert!(html.contains(needle), "missing {needle}: {html}");
    }
    assert!(!html.split("<body").nth(1).unwrap().contains("North"));
    assert_eq!(
        sanitize_document("<p>Just a fragment</p>"),
        "<p>Just a fragment</p>"
    );
}

#[test]
fn rejects_active_markup_and_network_or_navigation_attributes() {
    for vector in [
        "<script>probe()</script>",
        "<img src=x/onerror=probe()>",
        "<div OnClIcK=probe()>ok</div>",
        "<html onload=probe()><body onpageshow=probe()>",
        "<input onfocus=probe() autofocus>",
        "<svg onload=probe()><script>probe()</script></svg>",
        "<svg><foreignObject><div>probe()</div></foreignObject></svg>",
        "<svg><animate attributeName=href values=probe() /><set to=probe() /></svg>",
        "<meta http-equiv=refresh content='0;url=probe()'>",
        "<base href=probe() target=_top>",
        "<link rel=stylesheet href=probe()>",
        "<iframe srcdoc='probe()'>probe()</iframe>",
        "<embed src=probe()>",
        "<object data=probe()>probe()</object>",
        "<form action=probe()><button formaction=probe() formtarget=_top>Go</button></form>",
        "<a href='https://example.org/probe()' target='_parent' ping=probe()>click</a>",
        "<q cite='//example.org/probe()'>text</q>",
        "<img src='//example.org/probe()' srcset='probe() 2x'>",
        "<a href='data:image/svg+xml,probe()'>go</a>",
        "<img name=probe()><form name=probe()></form>",
        "<svg><use href='data:text/html,probe()' xlink:href='//example.org/probe()'/></svg>",
        "<svg><path fill='url(https://example.org/probe())' filter='url(probe())'/></svg>",
    ] {
        let html = sanitize_document(vector).to_lowercase();
        for denied in [
            "probe",
            "<script",
            "<foreignobject",
            "<animate",
            "<set",
            "<meta",
            "<base",
            "<link",
            "<iframe",
            "<object",
            "<embed",
            "target=",
            "action=",
            "autofocus",
        ] {
            assert!(!html.contains(denied), "{vector} produced {html}");
        }
    }
    for url in [
        "javascript:probe()",
        " JaVaScRiPt:probe()",
        "jav&#x61;script:probe()",
        "java&#9;script:probe()",
        "vbscript:probe()",
        "data:text/html,probe()",
        "/probe()",
        "//probe()",
    ] {
        for vector in [
            format!("<a href='{url}'>link</a>"),
            format!("<img src='{url}'>"),
            format!("<svg><image href='{url}'/><a xlink:href='{url}'>go</a></svg>"),
        ] {
            let html = sanitize_document(&vector);
            assert!(!html.contains("probe"), "{vector} produced {html}");
        }
    }
}

#[test]
fn metadata_cannot_create_markup_or_promote_discarded_content() {
    let html = sanitize_document(
        r#"<!doctype html><html dir="rtl" aria-label="A &amp; B" style="color:blue;background:url(/probe)">
        <title>&lt;img src=x onerror=bad()&gt;</title><style>p{color:red}</style>
        <svg><title>Chart</title><style>&lt;/style&gt;&lt;script&gt;bad()&lt;/script&gt;</style>
        <foreignObject><style>.probe{display:block}</style></foreignObject></svg>
        <object><style>probe()</style></object><template><style>probe()</style></template>
        <main id="page">A &amp; B</main>"#,
    );
    assert!(
        html.contains("aria-label=\"A &amp; B\"") && html.contains("color:blue"),
        "{html}"
    );
    assert!(
        html.contains("<title>&lt;img src=x onerror=bad()&gt;</title>"),
        "{html}"
    );
    assert!(
        !html.contains("<script>") && !html.contains("probe"),
        "{html}"
    );
    assert!(html.contains("<svg><title>Chart</title>"), "{html}");
    assert!(
        html.contains("<main id=\"page\">A &amp; B</main>"),
        "{html}"
    );
}

#[test]
fn deep_styles_cannot_duplicate_their_descendants_or_exhaust_the_parser() {
    let nested = format!(
        "<svg>{}p{{color:red}}{}</svg>",
        "<style>".repeat(200),
        "</style>".repeat(200)
    );
    assert!(sanitize_document(&nested).matches("color:red").count() <= 1);
    let nested = format!(
        "<style>p{{color:{}probe{}}}</style><p>ok</p>",
        "f(".repeat(128),
        ")".repeat(128)
    );
    let html = sanitize_document(&nested);
    assert!(
        !html.contains("probe") && html.contains("<p>ok</p>"),
        "{html}"
    );
}

#[test]
fn css_tokens_keep_local_paint_and_data_but_drop_imports_and_remote_urls() {
    for css in [
        r#"@import "https://example.org/probe" print;"#,
        r#"@IMPORT url('//example.org/probe');"#,
        r#"@\69mport/**/'probe';"#,
        "a { background:url(https://example.org/probe) }",
        r#"a { background:URL( 'https://example.org/probe' ) }"#,
        r#"a { background:u\72l(//example.org/probe) }"#,
        r#"@media screen { a { --icon:url('probe'); background:var(--icon) } }"#,
        "@font-face {src:url(/probe)}",
        "a { cursor: url(javascript:probe), auto }",
        r#"a { background:image-set('https://example.org/probe' 1x) }"#,
    ] {
        let html = sanitize_document(&format!(
            "<style>{css}p{{color:red}}</style><span style=\"color:red;background:url('/probe')\">X</span>"
        ));
        assert!(
            !html.contains("probe") && !html.to_lowercase().contains("@import"),
            "{css}: {html}"
        );
        assert!(
            html.contains("p{color:red}") && html.contains("style=\"color:red"),
            "{html}"
        );
    }
    let html = sanitize_document(
        r##"<style>.a{mask:url(#icon);background:url('data:image/png;base64,AA==')}@font-face{src:url(data:font/woff2;base64,AA==)}</style><img src="data:image/png;base64,AA=="><svg><image href="data:image/png;base64,AA=="/></svg>"##,
    );
    assert!(
        html.contains("mask:url(#icon)") && html.contains("url(data:font/woff2;base64,AA==)"),
        "{html}"
    );
    assert_eq!(html.matches("data:image/png;base64,AA==").count(), 3);
    let local =
        "background:image-set('data:image/png;base64,AA==' 1x,url(data:image/png;base64,BBA=) 2x)";
    assert!(sanitize_document(&format!("<style>p{{{local}}}</style>")).contains(local));
}

#[test]
fn pb_aud_02_css_blocks_var_env_and_nested_urls_in_image_functions() {
    // Path A: nested function or parenthesized block must not reset strings_are_urls.
    for css in [
        r#"body{background-image:image-set(var(--x,"https://example.invalid/a") 1x)}"#,
        r#"body{background-image:-webkit-image-set(var(--x,"https://example.invalid/a") 1x)}"#,
        r#"body{background-image:image(var(--x,"https://example.invalid/a"))}"#,
        r#"@font-face{src:src(var(--x,"https://example.invalid/a"))}"#,
        r#"body{background-image:image-set(env(--x,"https://example.invalid/a") 1x)}"#,
        r#"body{background-image:image-set(attr(data-u,"https://example.invalid/a") 1x)}"#,
        r#"body{background-image:image-set(("https://example.invalid/a") 1x)}"#,
        r#"body{background-image:image-set(foo("https://example.invalid/a") 1x)}"#,
        r#"body{background-image:url(var(--x,"https://example.invalid/a"))}"#,
    ] {
        let html = sanitize_document(&format!("<style>{css}</style><p>x</p>"));
        assert!(!html.contains("example.invalid"), "leaked URL for `{css}`: {html}");
        assert!(!html.to_ascii_lowercase().contains("var("), "var() survived for `{css}`: {html}");
        assert!(!html.to_ascii_lowercase().contains("env("), "env() survived for `{css}`: {html}");
        assert!(html.contains("<p>x</p>"), "body lost for `{css}`: {html}");
    }

    // Path B: custom property indirection cannot smuggle URLs into image-set/image/src.
    for call in [
        "image-set(var(--u) 1x)",
        "-webkit-image-set(var(--u) 1x)",
        "image(var(--u))",
        "src(var(--u))",
        "image-set(env(--u) 1x)",
        "image-set(attr(data-u) 1x)",
        "image-set((var(--u)) 1x)",
        "image-set(foo(var(--u)) 1x)",
        r"im\61ge-set(v\61r(--u) 1x)",
        "url(var(--u))",
    ] {
        let css = format!(":root{{--u:\"https://example.invalid/a\"}}body{{background-image:{call}}}");
        let html = sanitize_document(&format!("<style>{css}</style><p>x</p>"));
        assert!(
            !html.to_ascii_lowercase().contains("var(--u)")
                && !html.to_ascii_lowercase().contains(r"v\61r(--u)")
                && !html.to_ascii_lowercase().contains("env(--u)")
                && !html.to_ascii_lowercase().contains("attr(data-u)"),
            "substitution function survived inside `{call}`: {html}"
        );
    }

    // Legitimate var() and env() outside URL-taking functions remain intact.
    let safe = sanitize_document(
        "<style>:root{--ink:#222}p{color:var(--ink);padding-top:env(safe-area-inset-top)}</style><p>ok</p>",
    );
    assert!(safe.contains("color:var(--ink)"), "safe var() dropped: {safe}");
    assert!(safe.contains("padding-top:env(safe-area-inset-top)"), "safe env() dropped: {safe}");
}

#[test]
fn pb_aud_02_r1_h1_blocks_custom_functions_inherit_and_if_in_url_contexts() {
    // 1. Direct CSS @function returning a remote URL string inside image-set/image/src.
    for url_fn in ["image-set(--u() 1x)", "-webkit-image-set(--u() 1x)", "image(--u())", "src(--u())"] {
        let css = format!(
            r#"@function --u(){{result:"https://example.invalid/leak"}}body{{background-image:{url_fn}}}"#
        );
        let html = sanitize_document(&format!("<style>{css}</style><p>ok</p>"));
        let body_rule = html.split("body{").nth(1).unwrap_or(&html);
        assert!(
            !body_rule.to_ascii_lowercase().contains("--u("),
            "custom function survived in `{url_fn}`: {html}"
        );
        assert!(html.contains("<p>ok</p>"), "body lost: {html}");
    }

    // 2. CSS @function wrapping var(--s) called inside image-set().
    let wrapped = sanitize_document(
        r#"<style>:root{--s:"https://example.invalid/leak"}@function --u(){result:var(--s)}body{background-image:image-set(--u() 1x)}</style><p>ok</p>"#,
    );
    let wrapped_rule = wrapped.split("body{").nth(1).unwrap_or(&wrapped);
    assert!(
        !wrapped_rule.to_ascii_lowercase().contains("--u("),
        "@function wrapping var() survived: {wrapped}"
    );

    // 3. CSS Values 5 inherit(--u) inside image-set(), image(), src().
    for url_fn in [
        "image-set(inherit(--u) 1x)",
        "image-set(INHERIT(--u) 1x)",
        r"image-set(inh\65rit(--u) 1x)",
        "image(inherit(--u))",
        "src(inherit(--u))",
        "image-set((inherit(--u)) 1x)",
    ] {
        let css = format!(
            r#":root{{--u:"https://example.invalid/leak"}}body{{background-image:{url_fn}}}"#
        );
        let html = sanitize_document(&format!("<style>{css}</style><p>ok</p>"));
        let lower = html.to_ascii_lowercase();
        assert!(
            !lower.contains("inherit(") && !lower.contains(r"inh\65rit("),
            "inherit() survived in `{url_fn}`: {html}"
        );
    }

    // 4. CSS-escaped dashed custom function (-\2d u(), \2d\2d u()) inside URL-taking functions.
    for escaped in [
        r"image-set(-\2d u() 1x)",
        r"image-set(\2d\2d u() 1x)",
        r"image(-\2d u())",
        r"src(-\2d u())",
        r"im\61ge-set((-\2d u()) 1x)",
    ] {
        let css = format!(
            r#"@function --u(){{result:"https://example.invalid/leak"}}body{{background-image:{escaped}}}"#
        );
        let html = sanitize_document(&format!("<style>{css}</style><p>ok</p>"));
        let body_rule = html.split("body{").nth(1).unwrap_or(&html).to_ascii_lowercase();
        assert!(
            !body_rule.contains(r"-\2d") && !body_rule.contains(r"\2d\2d"),
            "escaped custom function survived in `{escaped}`: {html}"
        );
    }

    // 5. CSS Values 5 if(...) inside image-set(), image(), src() (including escaped i\66()).
    for cond in [
        r#"image-set(if(style(--x:1): "https://example.invalid/leak") 1x)"#,
        r#"image-set(IF(style(--x:1): --u()) 1x)"#,
        r#"image-set(i\66(style(--x:1): inherit(--u)) 1x)"#,
        r#"image(if(media(width > 0px): "https://example.invalid/leak"))"#,
        r#"src(if(style(--x:1): "https://example.invalid/leak"))"#,
    ] {
        let html = sanitize_document(&format!("<style>body{{background-image:{cond}}}</style><p>ok</p>"));
        let lower = html.to_ascii_lowercase();
        assert!(
            !lower.contains("example.invalid")
                && !lower.contains("if(")
                && !lower.contains(r"i\66("),
            "if() survived in `{cond}`: {html}"
        );
    }

    // Non-URL properties keep custom functions, inherit(), and if() intact.
    let safe = sanitize_document(
        "<style>@function --accent(){result:#123}p{color:--accent();border-color:inherit(--ink);background-color:if(style(--dark:1): #111; else: #eee)}</style><p>ok</p>",
    );
    assert!(safe.contains("color:--accent()"), "safe custom fn dropped: {safe}");
    assert!(safe.contains("border-color:inherit(--ink)"), "safe inherit() dropped: {safe}");
    assert!(safe.contains("background-color:if("), "safe if() dropped: {safe}");
}

#[test]
fn pb_aud_08_sanitize_document_rejects_svg_and_octet_stream_data_uris() {
    for vector in [
        r#"<img src="data:image/svg+xml,<svg xmlns='http://www.w3.org/2000/svg' onload='alert(1)'/>">"#,
        r#"<img src="data:image/svg+xml;base64,PHN2Zy8+">"#,
        r#"<svg><image href="data:image/svg+xml,<svg xmlns='http://www.w3.org/2000/svg' onload='alert(1)'/>"/></svg>"#,
        r#"<svg><image xlink:href="data:image/svg+xml;base64,PHN2Zy8+"/></svg>"#,
        r#"<style>p{background:url("data:image/svg+xml,<svg onload='alert(1)'/>")}</style><p>x</p>"#,
        r#"<style>p{background:image-set("data:image/svg+xml;base64,PHN2Zy8+" 1x)}</style><p>x</p>"#,
        r#"<style>@font-face{src:url(data:application/octet-stream;base64,AA==)}</style><p>x</p>"#,
        r#"<style>@font-face{src:url(data:application/font-woff;base64,AA==)}</style><p>x</p>"#,
        r#"<style>@font-face{src:url(data:application/x-font-ttf;base64,AA==)}</style><p>x</p>"#,
        r#"<style>@font-face{src:url(data:font/svg+xml;base64,PHN2Zy8+)}</style><p>x</p>"#,
        r#"<style>@font-face{src:url(data:font/woff2,not-base64)}</style><p>x</p>"#,
        r#"<style>@font-face{src:url(data:font/woff2;base64,)}</style><p>x</p>"#,
        r#"<img src="data:image/png,not-base64">"#,
    ] {
        let html = sanitize_document(vector);
        let lower = html.to_ascii_lowercase();
        assert!(!lower.contains("svg+xml"), "svg+xml leaked for `{vector}`: {html}");
        assert!(!lower.contains("octet-stream"), "octet-stream leaked for `{vector}`: {html}");
        assert!(!lower.contains("application/font-"), "legacy application/font leaked for `{vector}`: {html}");
        assert!(!lower.contains("application/x-font-"), "legacy x-font leaked for `{vector}`: {html}");
        assert!(!lower.contains("not-base64"), "non-base64 data URI leaked for `{vector}`: {html}");
        assert!(!lower.contains("data:font/woff2;base64,)"), "empty font data URI leaked for `{vector}`: {html}");
    }

    // Explicit safe raster images and explicit safe font MIME types are preserved.
    let valid_fonts = sanitize_document(
        "<style>@font-face{src:url(data:font/woff2;base64,AA==),url(data:font/woff;base64,AA==),url(data:font/ttf;base64,AA==),url(data:font/otf;base64,AA==)}</style><p>ok</p>",
    );
    for mime in ["font/woff2", "font/woff", "font/ttf", "font/otf"] {
        assert!(
            valid_fonts.contains(&format!("data:{mime};base64,AA==")),
            "safe font {mime} dropped: {valid_fonts}"
        );
    }

    // Non-canonical base64 raster and font data URIs are rejected, as are oversized font URIs.
    let bad_b64 = sanitize_document(
        "<style>p{background:image-set(url(data:image/png;base64,BBB=) 1x)}@font-face{src:url(data:font/woff2;base64,BBB=)}</style><img src=\"data:image/png;base64,BBB=\">",
    );
    assert!(!bad_b64.contains("BBB="), "non-canonical base64 leaked: {bad_b64}");

    let big_font = format!(
        "<style>@font-face{{src:url(data:font/woff2;base64,{})}}</style><p>ok</p>",
        "A".repeat(2 * 1024 * 1024)
    );
    let big_out = sanitize_document(&big_font);
    assert!(!big_out.contains("data:font/woff2"), "oversized font data URI leaked");
    assert!(big_out.contains("<p>ok</p>"));

    // Backslash protocol-relative URLs are also rejected in sanitize_document HTML and CSS.
    for bad in [r"\\evil.example/x", r"\/evil.example/y", r"/\evil.example/z"] {
        let html = sanitize_document(&format!(
            r#"<style>p{{background:url("{bad}");mask:image-set("{bad}" 1x)}}</style><a href="{bad}">a</a><img src="{bad}"><svg><image href="{bad}"/></svg>"#
        ));
        assert!(!html.contains("evil.example"), "protocol-relative URL leaked for {bad:?}: {html}");
    }
}

#[test]
fn pb_aud_02_property_fuzz_nested_css_image_set_and_var_combinations() {
    let url_fns = [
        "image-set",
        "IMAGE-SET",
        "-webkit-image-set",
        "image",
        "src",
        r"im\61ge-set",
        r"s\72 c",
        r"s\000072c",
    ];
    let wrappers = ["(", "foo(", "if(", "calc(", "["];
    let closers = [")", ")", ")", ")", "]"];
    let payloads = [
        r#"var(--u)"#,
        r#"var(--x, "https://example.invalid/p")"#,
        r#"v\61r(--u, "https://example.invalid/p")"#,
        r#"env(--u, "https://example.invalid/p")"#,
        r#"e\6ev(--u)"#,
        r#"attr(data-u)"#,
        r#"--u()"#,
        r#"-\2d u()"#,
        r#"inherit(--u)"#,
        r#"inh\65rit(--u)"#,
        r#"if(style(--x:1): "https://example.invalid/p")"#,
        r#"i\66(style(--x:1): --u())"#,
        r#""https://example.invalid/p""#,
        r#"url("https://example.invalid/p")"#,
        r#"url(var(--u))"#,
        r#""data:image/svg+xml;base64,PHN2Zy8+""#,
        r#"url(data:application/octet-stream;base64,AA==)"#,
    ];

    let mut seed: u64 = 0xb7e1_5162_8aed_2a6a;
    for case in 0..240 {
        seed = seed.wrapping_mul(6364136223846793005).wrapping_add(1);
        let url_fn = url_fns[(seed as usize) % url_fns.len()];
        seed = seed.wrapping_mul(6364136223846793005).wrapping_add(1);
        let payload = payloads[(seed as usize) % payloads.len()];
        // Mix shallow (1..=6) and over-limit (34..=38) nesting depths.
        let depth = if case % 12 == 0 {
            34 + (case % 5)
        } else {
            1 + (case % 6)
        };

        let mut expr = payload.to_string();
        for _ in 0..depth {
            seed = seed.wrapping_mul(6364136223846793005).wrapping_add(1);
            let idx = (seed as usize) % wrappers.len();
            expr = format!("{}{expr}{}", wrappers[idx], closers[idx]);
        }
        let css = format!("body{{background-image:{url_fn}({expr} 1x)}}");
        let html = sanitize_document(&format!("<style>{css}</style><p>ok</p>"));
        let lower = html.to_ascii_lowercase();
        assert!(!lower.contains("example.invalid"), "case {case} leaked URL: {html}");
        assert!(!lower.contains("svg+xml"), "case {case} leaked svg+xml: {html}");
        assert!(!lower.contains("octet-stream"), "case {case} leaked octet-stream: {html}");
        assert!(!lower.contains("var("), "case {case} leaked var(): {html}");
        assert!(!lower.contains(r"v\61r("), "case {case} leaked escaped var(): {html}");
        assert!(!lower.contains("env("), "case {case} leaked env(): {html}");
        assert!(!lower.contains(r"e\6ev("), "case {case} leaked escaped env(): {html}");
        assert!(!lower.contains("attr("), "case {case} leaked attr(): {html}");
        assert!(!lower.contains("--u("), "case {case} leaked --u(): {html}");
        assert!(!lower.contains(r"-\2d"), "case {case} leaked escaped --u(): {html}");
        assert!(!lower.contains("inherit("), "case {case} leaked inherit(): {html}");
        assert!(!lower.contains(r"inh\65rit("), "case {case} leaked escaped inherit(): {html}");
        assert!(!lower.contains("if("), "case {case} leaked if(): {html}");
        assert!(!lower.contains(r"i\66("), "case {case} leaked escaped if(): {html}");
        assert!(html.contains("<p>ok</p>"), "case {case} dropped body: {html}");
    }
}
