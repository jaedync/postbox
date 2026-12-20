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
        "background:image-set('data:image/png;base64,AA==' 1x,url(data:image/png;base64,BBB=) 2x)";
    assert!(sanitize_document(&format!("<style>p{{{local}}}</style>")).contains(local));
}
