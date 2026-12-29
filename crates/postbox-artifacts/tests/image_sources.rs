use postbox_artifacts::form::{FormSchema, is_safe_media_url};
use postbox_artifacts::gallery::GalleryPayload;
use postbox_artifacts::html::sanitize_document;
use postbox_artifacts::markdown::{render_markdown_safe, sanitize_html};
use serde_json::json;

fn gallery_accepts(src: &str) -> bool {
    let gallery: GalleryPayload = serde_json::from_value(json!({
        "items": [{ "id": "one", "title": "Plot", "src": src }]
    }))
    .unwrap();
    gallery.validate().is_ok()
}

#[test]
fn image_sources_match_the_web_client() {
    let cases: Vec<(String, bool)> =
        serde_json::from_str(include_str!("image_sources.json")).unwrap();
    for (src, allowed) in cases {
        assert_eq!(gallery_accepts(&src), allowed, "gallery: {src:?}");
        for media in [
            json!({ "kind": "image", "url": src, "alt": "Plot" }),
            json!({ "kind": "video", "url": "/clip.mp4", "poster": src }),
        ] {
            let form: FormSchema = serde_json::from_value(json!({
                "fields": [{ "type": "text", "id": "notes", "label": "Notes" }], "media": [media]
            }))
            .unwrap();
            assert_eq!(form.validate().is_ok(), allowed, "form: {media:?}");
        }
        if src.trim().to_ascii_lowercase().starts_with("data:") {
            assert!(!is_safe_media_url(&src), "no video data URLs");
            let link = render_markdown_safe(&format!("[Plot]({src})"));
            assert!(!link.contains("href="), "no links to data URLs");
            let markdown = render_markdown_safe(&format!("![Plot]({src})"));
            assert_eq!(markdown.contains("<img src="), allowed, "markdown: {src:?}");
            let html = sanitize_html(&format!(r#"<img src="{src}">"#));
            assert_eq!(html.contains("src="), allowed, "html: {src:?}");
            let doc_img = sanitize_document(&format!(r#"<img src="{src}">"#));
            assert_eq!(doc_img.contains("src="), allowed, "doc img: {src:?}");
            let doc_svg = sanitize_document(&format!(r#"<svg><image href="{src}"/></svg>"#));
            assert_eq!(doc_svg.contains("href="), allowed, "doc svg image: {src:?}");
            let doc_css = sanitize_document(&format!(r#"<style>p{{background:url("{src}")}}</style>"#));
            assert_eq!(doc_css.contains("url("), allowed, "doc css url: {src:?}");
        }
    }
}

#[test]
fn data_images_are_bounded_by_the_json_body_limit() {
    let mut src = format!("data:image/png;base64,{}", "A".repeat(2 * 1024 * 1024 - 24));
    assert!(gallery_accepts(&src));
    src.push_str("AAAA");
    assert!(!gallery_accepts(&src));
}
