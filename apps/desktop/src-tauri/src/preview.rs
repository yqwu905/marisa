//! Serve a fixed, opaque-origin viewer. No project content in URLs or files.
//! The parent hands the document to this exact window once, after its handshake.
pub const BOOTSTRAP: &str = r#"<!doctype html><html><head><meta charset="utf-8"><title>Marisa</title></head><body><script>
if (parent !== window) {
  const receive = (event) => {
    if (event.source !== parent || event.data?.kind !== "marisa-html" || typeof event.data.content !== "string") return;
    removeEventListener("message", receive);
    document.open();
    document.write(event.data.content);
    document.close();
  };
  addEventListener("message", receive);
  parent.postMessage({kind:"marisa-viewer-ready"}, "*");
}
</script></body></html>"#;

pub fn response<T>(body: T) -> hyper::Response<T> {
    hyper::Response::builder().header("Content-Type","text/html; charset=utf-8")
      .header("X-Content-Type-Options","nosniff")
      .header("Referrer-Policy","no-referrer")
      .header("Cache-Control","no-store")
      .header("Permissions-Policy","camera=(), microphone=(), geolocation=(), payment=(), usb=()")
      .header("Content-Security-Policy","sandbox allow-scripts; default-src 'none'; base-uri 'none'; form-action 'none'; object-src 'none'; connect-src 'none'; frame-src 'none'; worker-src 'none'; img-src data: blob:; media-src data: blob:; font-src data:; style-src 'unsafe-inline'; script-src 'unsafe-inline'")
      .body(body).expect("static preview headers")
}

#[test]
fn viewer_does_not_grant_credentials_or_external_resources() {
    let response = response(BOOTSTRAP);
    let policy = response.headers()["content-security-policy"]
        .to_str()
        .unwrap();
    for restriction in [
        "sandbox allow-scripts;",
        "default-src 'none'",
        "connect-src 'none'",
        "form-action 'none'",
        "frame-src 'none'",
    ] {
        assert!(policy.contains(restriction));
    }
    assert!(!policy.contains("allow-same-origin") && !policy.contains("allow-popups"));
    assert!(BOOTSTRAP.contains("event.source !== parent"));
}
