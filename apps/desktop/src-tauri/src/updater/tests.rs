use super::*;
use crate::coordinator::defaults;
use releases::{choose, version, Asset, WindowsPackageFamily};
use serde_json::{json, Value};
use std::{collections::HashMap, fs};
use tempfile::TempDir;
use tokio::{io::AsyncBufReadExt, io::BufReader, net::TcpListener, sync::Notify, task::JoinHandle};

const LATEST: &str = "/repos/yqwu905/marisa/releases/latest";
const LIST: &str = "/repos/yqwu905/marisa/releases?per_page=20";
const NAME: &str = "Marisa_0.2.0_x64-setup.exe";
const CONTENT: &str = "fixture installer bytes";
const PAGE: &str = "https://github.com/yqwu905/marisa/releases/tag/v0.2.0";

fn age_file(path: &Path, age: Duration) {
    let mut options = fs::OpenOptions::new();
    options.read(true);
    #[cfg(windows)]
    {
        use std::os::windows::fs::OpenOptionsExt;
        options.access_mode(0x100).custom_flags(0x02000000); // FILE_WRITE_ATTRIBUTES, FILE_FLAG_BACKUP_SEMANTICS
    }
    options
        .open(path)
        .unwrap()
        .set_modified(SystemTime::now() - age - Duration::from_secs(1))
        .unwrap();
}

fn digest(bytes: &str) -> String {
    hex::encode(ring::digest::digest(&SHA256, bytes.as_bytes()).as_ref())
}

#[test]
fn semantic_version_precedence() {
    let tags = [
        "V0.2.0-alpha",
        "v0.2.0-alpha.2",
        "0.2.0-alpha.10",
        "0.2.0-beta",
        "0.2.0",
        "0.10.0",
        "1.0.0",
    ];
    for pair in tags.windows(2) {
        assert!(version(pair[0]).unwrap() < version(pair[1]).unwrap());
    }
    assert_eq!(
        version("v0.2.0+build.91").unwrap(),
        version("0.2.0+another").unwrap()
    );
    for invalid in ["main", "1.2", "1.02.3", "1.2.3-alpha.01"] {
        assert!(version(invalid).is_err());
    }
}

#[test]
fn native_assets_and_fallbacks() {
    use UpdateInstallKind::*;
    let assets = [
        NAME,
        "Marisa_0.2.0_x64_en-US.msi",
        "Marisa_arm64.dmg",
        "Marisa_x86_64.dmg",
        "Marisa_universal.dmg",
        "Marisa_amd64.deb",
        "Marisa_aarch64.AppImage",
        "Marisa_x86_64.AppImage",
        "Marisa_x64-setup.exe.sig",
        "SHA256SUMS.txt",
        "Marisa_i686.AppImage",
        "Marisa_x64-setup.exe.blockmap",
        "Marisa_aarch64.AppImage.sha256",
        "Marisa_x64_arm64.dmg",
        "Marisa-setup.exe",
        "Marisa_arm64-setup.exe",
    ]
    .map(|name| Asset {
        name: name.into(),
        browser_download_url: String::new(),
        size: 0,
        digest: None,
    });
    for (os, arch, span, index, kind) in [
        ("windows", "x64", 0..16, 0, WindowsNsis),
        ("windows", "arm64", 0..16, 15, WindowsNsis),
        ("darwin", "arm64", 0..16, 2, MacosDmg),
        ("darwin", "x64", 0..16, 3, MacosDmg),
        ("darwin", "arm64", 3..16, 4, MacosDmg),
        ("linux", "arm64", 0..16, 6, LinuxAppimage),
        ("linux", "x64", 0..16, 7, LinuxAppimage),
        ("linux", "x64", 4..7, 5, LinuxDeb),
    ] {
        let (asset, k) = choose(&assets[span], (os, arch), WindowsPackageFamily::Nsis).unwrap();
        assert_eq!((&asset.name, k), (&assets[index].name, kind));
    }
    for target in [("windows", "arm64"), ("linux", "arm64"), ("darwin", "x64")] {
        assert!(choose(&assets[8..15], target, WindowsPackageFamily::Nsis).is_none());
    }
}

#[test]
fn rejects_unsafe_filenames_and_pages() {
    for name in [
        "",
        "../outside.exe",
        "/etc/hosts",
        "C:\\evil.exe",
        "name:stream",
        "bad\nname",
        "lpt1.msi",
        "a..b",
        "name. ",
    ] {
        assert!(safe_name(name).is_err(), "{name}");
    }
    let source = Source::loopback(
        "http://127.0.0.1:1234".parse().unwrap(),
        ("darwin", "arm64"),
    );
    assert!(source.page_url(PAGE).is_ok());
    for url in [
        "https://github.com/yqwu905/marisa-extra",
        "https://github.com/yqwu905/marisa/../other",
        "https://github.com/yqwu905/marisa/\nfoo",
        "http://github.com/yqwu905/marisa",
        "https://github.com.evil.test/yqwu905/marisa",
    ] {
        assert!(source.page_url(url).is_err(), "{url}");
    }
    assert!(source
        .url("https://release-assets.githubusercontent.com/foo")
        .is_ok());
    for url in [
        "http://github.com/path",
        "https://github.com.evil.test/",
        "https://notgithubusercontent.com/foo",
        "http://127.0.0.1:5678/foo",
    ] {
        assert!(source.url(url).is_err(), "{url}");
    }
}

#[test]
fn legacy_settings_load_and_update_on_disk() {
    let root = tempfile::tempdir().unwrap();
    fs::write(
        root.path().join("settings.json"),
        json!({
            "defaultUpstreamProxyMode":"direct","defaultUpstreamProxyUrl":null,
            "defaultApprovalMode":"ask","smartApprovalModel":"old","sidecarIdleTimeoutSec":73,
        })
        .to_string(),
    )
    .unwrap();
    let create = || {
        Core::new(
            root.path().into(),
            root.path().into(),
            Arc::new(|_, _| Ok(())),
        )
        .unwrap()
    };
    let core = create();
    let original = core.settings.lock().clone();
    assert!(original.auto_check_updates);
    assert!(!original.include_prerelease_updates);
    let updated = core
        .update_settings(&json!({"autoCheckUpdates":false, "includePrereleaseUpdates":true}))
        .unwrap();
    drop(core);
    assert_eq!(updated, *create().settings.lock());
    assert_eq!(
        updated,
        AppSettings {
            auto_check_updates: false,
            include_prerelease_updates: true,
            ..original
        }
    );
}

// Routes can change between checks, and a partial HTTP body can be held open until cancelled.
#[derive(Clone)]
struct Response {
    status: &'static str,
    headers: String,
    body: String,
    stall: bool,
    tail: Option<(Arc<Notify>, String)>,
}
impl Response {
    fn text(body: impl Into<String>) -> Self {
        let body = body.into();
        Self {
            status: "200 OK",
            headers: format!("Content-Length: {}\r\n", body.len()),
            body,
            stall: false,
            tail: None,
        }
    }
    fn status(status: &'static str) -> Self {
        Self {
            status,
            ..Self::text("")
        }
    }
}
#[derive(Default)]
struct Routes {
    paths: HashMap<String, Response>,
    requests: Vec<(String, String)>,
}
struct Mock {
    base: String,
    routes: Arc<Mutex<Routes>>,
    partial_sent: Arc<Notify>,
    task: JoinHandle<()>,
}
impl Drop for Mock {
    fn drop(&mut self) {
        self.task.abort()
    }
}

impl Mock {
    async fn new() -> Self {
        let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
        let base = format!("http://{}", listener.local_addr().unwrap());
        let routes = Arc::new(Mutex::new(Routes::default()));
        let partial_sent = Arc::new(Notify::new());
        let state = routes.clone();
        let sent = partial_sent.clone();
        let task = tokio::spawn(async move {
            loop {
                let (stream, _) = listener.accept().await.unwrap();
                let state = state.clone();
                let sent = sent.clone();
                tokio::spawn(async move {
                    let mut stream = BufReader::new(stream);
                    let mut request = String::new();
                    loop {
                        let mut line = String::new();
                        if stream.read_line(&mut line).await? == 0 {
                            return std::io::Result::Ok(());
                        }
                        if line == "\r\n" {
                            break;
                        }
                        request.push_str(&line);
                    }
                    let path = request.split_whitespace().nth(1).unwrap().to_owned();
                    let reply = {
                        let mut state = state.lock();
                        state.requests.push((path.clone(), request));
                        state
                            .paths
                            .get(&path)
                            .cloned()
                            .unwrap_or_else(|| Response::status("404 Not Found"))
                    };
                    let head = format!(
                        "HTTP/1.1 {}\r\n{}Connection: close\r\n\r\n",
                        reply.status, reply.headers
                    );
                    stream.get_mut().write_all(head.as_bytes()).await?;
                    stream.get_mut().write_all(reply.body.as_bytes()).await?;
                    if let Some((gate, tail)) = reply.tail {
                        sent.notify_one();
                        gate.notified().await;
                        stream.get_mut().write_all(tail.as_bytes()).await?;
                    }
                    if reply.stall {
                        sent.notify_one();
                        let mut end = [0u8; 1];
                        let _ = stream.read(&mut end).await?;
                    }
                    Ok(())
                });
            }
        });
        Self {
            base,
            routes,
            partial_sent,
            task,
        }
    }
    fn route(&self, path: &str, response: Response) {
        self.routes.lock().paths.insert(path.into(), response);
    }
    fn count(&self, path: &str) -> usize {
        self.routes
            .lock()
            .requests
            .iter()
            .filter(|(p, _)| p == path)
            .count()
    }
}

struct Fixture {
    core: Arc<Core>,
    server: Mock,
    events: Arc<Mutex<Vec<UpdateState>>>,
    release: Value,
    settings: AppSettings,
    _root: TempDir,
}
impl Fixture {
    async fn install_update(
        &self,
        force: bool,
        tag: Option<&str>,
        sha: Option<&str>,
    ) -> Result<InstallUpdateResult> {
        self.core
            .install_update(force, tag, sha, self.core.shutdown_services())
            .await
    }

    async fn new() -> Self {
        let root = tempfile::tempdir().unwrap();
        let server = Mock::new().await;
        let events = Arc::new(Mutex::new(Vec::new()));
        let received = events.clone();
        let callback: Events = Arc::new(move |name, value| {
            if name == EVENT {
                received.lock().push(serde_json::from_value(value)?);
            }
            Ok(())
        });
        let mut core = Core::new_with_version(
            root.path().into(),
            root.path().into(),
            "0.1.0".into(),
            callback.clone(),
            None,
        )
        .unwrap();
        Arc::get_mut(&mut core).unwrap().updater = Updater::with_source(
            root.path(),
            "0.1.0".into(),
            callback,
            Source::loopback(server.base.parse().unwrap(), ("windows", "x64")),
        );
        let settings = AppSettings {
            default_upstream_proxy_mode: ProxyMode::Direct,
            ..defaults()
        };
        *core.settings.lock() = settings.clone();
        let sha = digest(CONTENT);
        let release = json!({"tag_name":"v0.2.0","html_url":PAGE,"draft":false,"prerelease":false,
            "assets":[{"name":NAME,"browser_download_url":format!("{}/installer",server.base),"size":CONTENT.len(),"digest":format!("sha256:{sha}")},
            {"name":"Sha256Sums.TxT","browser_download_url":format!("{}/sums",server.base),"size":128}]});
        server.route(LATEST, Response::text(release.to_string()));
        server.route(
            "/sums",
            Response::text(format!(
                "{}  ignored.msi\r\n{} *{NAME}\r\n",
                "0".repeat(64),
                sha.to_uppercase()
            )),
        );
        server.route("/installer", Response::text(CONTENT));
        Self {
            _root: root,
            core,
            server,
            events,
            release,
            settings,
        }
    }
    async fn check(&self) -> Result<UpdateState> {
        self.core.check_for_updates(false).await
    }
    async fn download(&self) -> Result<UpdateState> {
        self.core.updater.download(&self.settings).await
    }
}

#[tokio::test]
async fn download_verify_cache_hit_recheck_and_install_tamper() {
    let f = Fixture::new().await;
    let available = f.check().await.unwrap();
    assert_eq!(available.status, Available);
    assert!(available.can_auto_install);
    assert_eq!(
        selected_asset(&available).unwrap().sha256,
        Some(digest(CONTENT))
    );
    let cache = &f.core.updater.cache;
    fs::create_dir_all(cache).unwrap();
    fs::write(cache.join("old.msi"), "stale").unwrap();
    age_file(&cache.join("old.msi"), STALE_INSTALLER_AGE);
    let ready = f.download().await.unwrap();
    assert_eq!(ready.status, Ready);
    assert!(ready.sha256_verified);
    assert_eq!(
        fs::read_to_string(ready.downloaded_path.as_ref().unwrap()).unwrap(),
        CONTENT
    );
    assert!(!cache.join("old.msi").exists());
    assert_eq!(
        f.events.lock().iter().map(|s| s.status).collect::<Vec<_>>(),
        [Checking, Available, Downloading, Verifying, Ready]
    );
    let verifying = f.events.lock()[3].progress.clone().unwrap();
    assert_eq!(verifying.percent, Some(100.0));
    assert_eq!(verifying.downloaded_bytes, CONTENT.len() as u64);
    assert_eq!(f.check().await.unwrap().status, Ready);
    assert_eq!(f.download().await.unwrap().status, Ready);
    assert_eq!(f.server.count("/installer"), 1);
    let headers = f.server.routes.lock().requests[0].1.to_lowercase();
    for header in [
        "user-agent: marisa/0.1.0",
        "accept: application/vnd.github+json",
        "x-github-api-version: 2022-11-28",
    ] {
        assert!(headers.contains(header));
    }

    fs::write(
        ready.downloaded_path.as_ref().unwrap(),
        "modified after download",
    )
    .unwrap();
    assert!(f
        .install_update(false, None, None)
        .await
        .unwrap_err()
        .to_string()
        .contains("SHA-256 mismatch"));
    assert_eq!(f.core.updater.state().status, Error);
    assert!(!f.core.updater.state().sha256_verified);
    assert_eq!(f.download().await.unwrap().status, Ready);
    assert_eq!(f.server.count("/installer"), 2);
}

#[tokio::test]
async fn manifest_only_manual_fallback_and_conflicting_checksum() {
    let mut f = Fixture::new().await;
    f.release["assets"][0]["digest"] = Value::Null;
    f.server
        .route(LATEST, Response::text(f.release.to_string()));
    f.server.route(
        "/sums",
        Response::text(format!("{}  {NAME}\r\n", digest(CONTENT))),
    );
    assert!(f.check().await.unwrap().can_auto_install);
    f.server.route(
        "/sums",
        Response::text(format!("{}  other.msi\n", digest(CONTENT))),
    );
    let unchecked = f.check().await.unwrap();
    assert!(!unchecked.can_auto_install);
    assert!(f.download().await.is_err());
    f.release["assets"][0]["digest"] = json!(format!("sha256:{}", digest(CONTENT)));
    f.server
        .route(LATEST, Response::text(f.release.to_string()));
    assert!(f.check().await.unwrap().can_auto_install);
    f.server.route(
        "/sums",
        Response::text(format!("{} *{NAME}\n", "0".repeat(64))),
    );
    assert!(f
        .check()
        .await
        .unwrap_err()
        .to_string()
        .contains("SHA-256 mismatch"));
    f.server
        .route("/sums", Response::text("x".repeat(256 * 1024 + 1)));
    assert!(f
        .check()
        .await
        .unwrap_err()
        .to_string()
        .contains("size limit"));
}

#[tokio::test]
async fn rejected_download_and_retry() {
    let f = Fixture::new().await;
    f.check().await.unwrap();
    f.server.route("/installer", Response::text("bad bytes"));
    assert!(f
        .download()
        .await
        .unwrap_err()
        .to_string()
        .contains("SHA-256 mismatch"));
    let state = f.core.updater.state();
    assert_eq!(state.status, Error);
    assert!(state.release.is_some() && state.downloaded_path.is_none() && !state.sha256_verified);
    assert_eq!(
        fs::read_dir(f.core.updater.cache.join("tmp"))
            .unwrap()
            .count(),
        0
    );
    f.server.route(
        "/installer",
        Response {
            headers: format!("Content-Length: {}\r\n", MAX_INSTALLER + 1),
            ..Response::text("")
        },
    );
    assert!(f
        .download()
        .await
        .unwrap_err()
        .to_string()
        .contains("512 MiB"));
    f.server.route("/installer", Response::text(CONTENT));
    assert_eq!(f.download().await.unwrap().status, Ready);
}

#[tokio::test]
async fn cancel_stalled_download_and_deduplicate() {
    let f = Fixture::new().await;
    f.check().await.unwrap();
    f.server.route(
        "/installer",
        Response {
            headers: "Content-Length: 100\r\n".into(),
            stall: true,
            ..Response::text("partial")
        },
    );
    let worker = f.core.clone();
    let settings = f.settings.clone();
    let download = tokio::spawn(async move { worker.updater.download(&settings).await });
    tokio::time::timeout(Duration::from_secs(5), f.server.partial_sent.notified())
        .await
        .unwrap();
    let duplicate = f.download();
    tokio::pin!(duplicate);
    assert!(futures_util::poll!(&mut duplicate).is_pending());
    assert_eq!(f.check().await.unwrap().status, Downloading);
    assert_eq!(f.server.count(LATEST), 1);
    let cancelled = tokio::time::timeout(Duration::from_secs(3), f.core.updater.cancel())
        .await
        .unwrap()
        .unwrap();
    assert_eq!(cancelled.status, Available);
    assert!(cancelled.progress.is_none() && cancelled.error.is_none());
    assert_eq!(download.await.unwrap().unwrap(), cancelled);
    assert_eq!(duplicate.await.unwrap(), cancelled);
    assert_eq!(f.server.count("/installer"), 1);
    assert_eq!(
        fs::read_dir(f.core.updater.cache.join("tmp"))
            .unwrap()
            .count(),
        0
    );
    f.server.route("/installer", Response::text(CONTENT));
    assert_eq!(f.download().await.unwrap().status, Ready);
}

#[tokio::test]
async fn release_channels_rate_limits_and_silent_failures() {
    let mut f = Fixture::new().await;
    f.server
        .route(LATEST, Response::status("429 Too Many Requests"));
    assert_eq!(f.core.check_for_updates(true).await.unwrap().status, Idle);
    f.server.route(LATEST, Response::status("404 Not Found"));
    assert_eq!(f.check().await.unwrap().status, UpToDate);
    f.core.settings.lock().include_prerelease_updates = true;
    let channel = |tag: &str, draft: bool| json!({"tag_name":tag,"draft":draft,"prerelease":true,"assets":[],"html_url":PAGE});
    f.server.route(
        LIST,
        Response::text(
            json!([
                channel("v0.3.0-alpha.10", false),
                channel("v4.0.0", true),
                channel("nightly", false),
                channel("v0.3.0-alpha.2", false),
                f.release
            ])
            .to_string(),
        ),
    );
    let pre = f.check().await.unwrap();
    assert_eq!(pre.release.as_ref().unwrap().version, "0.3.0-alpha.10");
    assert!(!pre.can_auto_install);
    f.server.route(LIST, Response::status("403 Forbidden"));
    assert_eq!(f.core.check_for_updates(true).await.unwrap(), pre);
    assert!(f
        .check()
        .await
        .unwrap_err()
        .to_string()
        .contains("rate limit"));
    f.server.route(LIST, Response::text("[]"));
    assert_eq!(f.check().await.unwrap().status, UpToDate);
    f.core.settings.lock().include_prerelease_updates = false;
    f.release["tag_name"] = json!("v0.1.0+build.2");
    f.server
        .route(LATEST, Response::text(f.release.to_string()));
    assert_eq!(f.check().await.unwrap().status, UpToDate);
}

#[tokio::test]
async fn blocks_redirect_to_another_loopback_origin() {
    let f = Fixture::new().await;
    let other = Mock::new().await;
    let redirect = Response {
        status: "302 Found",
        headers: format!("Location: {}/outside\r\n", other.base),
        ..Response::text("")
    };
    f.server.route("/sums", redirect.clone());
    assert!(format!("{:#}", f.check().await.unwrap_err()).contains("untrusted"));
    f.server.route("/sums", Response::text(""));
    f.check().await.unwrap();
    f.server.route("/installer", redirect);
    assert!(format!("{:#}", f.download().await.unwrap_err()).contains("untrusted"));
    assert_eq!(other.count("/outside"), 0);
}

#[tokio::test]
async fn silent_check_keeps_available_visible_and_cannot_replace_a_completed_download() {
    let f = Fixture::new().await;
    let available = f.check().await.unwrap();
    let gate = Arc::new(Notify::new());
    let body =
        json!({"tag_name":"v0.1.0", "html_url":PAGE,"draft":false,"prerelease":false,"assets":[]})
            .to_string();
    f.server.route(
        LATEST,
        Response {
            headers: format!("Content-Length: {}\r\n", body.len()),
            tail: Some((gate.clone(), body)),
            ..Response::text("")
        },
    );
    let worker = f.core.clone();
    let check = tokio::spawn(async move { worker.check_for_updates(true).await });
    tokio::time::timeout(Duration::from_secs(5), f.server.partial_sent.notified())
        .await
        .unwrap();
    assert_eq!(f.core.updater.state(), available);
    let ready = f.download().await.unwrap();
    assert_eq!(ready.status, Ready);
    gate.notify_one();
    assert_eq!(check.await.unwrap().unwrap(), ready);
    assert_eq!(f.core.updater.state(), ready);
}

#[tokio::test]
async fn accepts_ten_redirects_and_rejects_an_eleventh() {
    let f = Fixture::new().await;
    let redirect = |path: &str| Response {
        status: "302 Found",
        headers: format!("Location: {path}\r\n"),
        ..Response::text("")
    };
    f.server.route(LATEST, redirect("/hop/1"));
    for n in 1..10 {
        f.server
            .route(&format!("/hop/{n}"), redirect(&format!("/hop/{}", n + 1)));
    }
    f.server
        .route("/hop/10", Response::text(f.release.to_string()));
    assert_eq!(f.check().await.unwrap().status, Available);
    f.server.route("/hop/10", redirect("/hop/11"));
    assert!(format!("{:#}", f.check().await.unwrap_err()).contains("excessive"));
    assert_eq!(f.server.count("/hop/11"), 0);
}

#[tokio::test]
async fn windows_install_counts_sessions_across_projects_and_preserves_verified_file() -> Result<()>
{
    let f = Fixture::new().await;
    let db = &f.core.db;
    for (project_name, statuses) in [
        ("current", vec!["idle"]),
        (
            "other",
            vec!["starting", "running", "waiting_approval", "closed"],
        ),
    ] {
        let project = db.project(None, &json!({"name":project_name}), &ApprovalMode::Ask)?;
        for status in statuses {
            let s = db.session(&json!({"projectId":project["id"],"scope":"project"}), None)?;
            db.update::<AgentSessionRecord>(
                db::Table::Sessions,
                s["id"].as_str().unwrap(),
                json!({"status":status}),
                &["status"],
            )?;
        }
    }
    f.check().await?;
    let ready = f.download().await?;
    let blocked = f.install_update(false, None, None).await?;
    assert_eq!(
        serde_json::to_value(blocked)?,
        json!({"started":false, "willRestart":false, "blockedByActiveWork":true, "activeWorkCount":3, "blockedByOtherInstance":false})
    );
    let state = f.core.updater.state();
    assert_eq!(state.status, Ready);
    assert_eq!(state.downloaded_path, ready.downloaded_path);
    assert!(state.sha256_verified && state.error.is_none());
    // This fixture is plain text, so forcing reaches the platform check or fails at OS spawn.
    let error = f
        .install_update(true, None, None)
        .await
        .unwrap_err()
        .to_string();
    assert_eq!(f.core.updater.state().status, Error);
    f.core.ensure_accepting_work()?;
    assert!(error.contains(if cfg!(windows) {
        "Could not launch"
    } else {
        "requires Windows"
    }));
    Ok(())
}

#[cfg(unix)]
#[tokio::test]
async fn open_terminal_alone_blocks_windows_handoff() -> Result<()> {
    let f = Fixture::new().await;
    let project = f
        .core
        .db
        .project(None, &json!({"name":"work"}), &ApprovalMode::Ask)?;
    let folder = f.core.db.folder(None, &json!({"projectId":project["id"],"alias":"F","locationType":"local","path":f._root.path()}))?;
    let info = f
        .core
        .open_terminal(crate::db::id(), db::field(&folder, "id")?, 80, 24)
        .await?;
    f.check().await?;
    f.download().await?;
    let blocked = f.install_update(false, None, None).await?;
    assert!(blocked.blocked_by_active_work && !blocked.will_restart);
    assert_eq!(blocked.active_work_count, 1);
    assert_eq!(f.core.active_work_count(), 1);
    assert_eq!(f.core.updater.state().status, Ready);
    f.core.close_terminal(&info.id).await?;
    assert_eq!(f.core.active_work_count(), 0);
    Ok(())
}

fn hold_body(server: &Mock, path: &str, body: String) -> Arc<Notify> {
    let gate = Arc::new(Notify::new());
    server.route(
        path,
        Response {
            headers: format!("Content-Length: {}\r\n", body.len()),
            tail: Some((gate.clone(), body)),
            ..Response::text("")
        },
    );
    gate
}

impl Fixture {
    fn allow_prerelease(&self) -> Result<AppSettings> {
        let mut pre = self.release.clone();
        pre["tag_name"] = json!("v0.3.0-beta.1");
        pre["prerelease"] = json!(true);
        self.server
            .route(LIST, Response::text(json!([pre]).to_string()));
        self.core
            .update_settings(&json!({"includePrereleaseUpdates":true}))
    }

    async fn request_pending(&self) {
        tokio::time::timeout(Duration::from_secs(5), self.server.partial_sent.notified())
            .await
            .unwrap();
    }
}

#[tokio::test]
async fn prerelease_opt_out_clears_ready_state_and_both_entry_points_enforce_channel() -> Result<()>
{
    let f = Fixture::new().await;
    let enabled = f.allow_prerelease()?;
    f.check().await?;
    let ready = f.core.updater.download(&enabled).await?;
    assert!(ready.release.as_ref().unwrap().prerelease && ready.sha256_verified);
    let disabled = f
        .core
        .update_settings(&json!({"includePrereleaseUpdates":false}))?;
    let idle = f.core.updater.state();
    assert_eq!((idle.status, idle.revision), (Idle, ready.revision + 1));
    assert!(
        idle.release.is_none()
            && idle.downloaded_path.is_none()
            && idle.progress.is_none()
            && idle.error.is_none()
    );
    assert!(!idle.sha256_verified && !idle.can_auto_install);
    assert_eq!(f.events.lock().last(), Some(&idle));
    assert!(f.install_update(false, None, None).await.is_err());

    // Exercise each entry point independently with a ready, cached prerelease.
    for install in [false, true] {
        f.allow_prerelease()?;
        assert_eq!(f.check().await?.status, Ready);
        let error = if install {
            f.core
                .updater
                .claim_install(&disabled, None, None)
                .unwrap_err()
        } else {
            f.core.updater.download(&disabled).await.unwrap_err()
        };
        assert!(error
            .to_string()
            .contains("Prerelease updates are disabled"));
        assert_eq!(f.core.updater.state().status, Idle);
    }
    assert_eq!(f.server.count("/installer"), 1);
    Ok(())
}

#[tokio::test]
async fn prerelease_opt_out_cancels_stalled_transfer_and_preserves_idle() -> Result<()> {
    let f = Fixture::new().await;
    let enabled = f.allow_prerelease()?;
    f.check().await?;
    let _gate = hold_body(&f.server, "/installer", CONTENT.into());
    let core = f.core.clone();
    let transfer = tokio::spawn(async move { core.updater.download(&enabled).await });
    f.request_pending().await;
    f.core
        .update_settings(&json!({"includePrereleaseUpdates":false}))?;
    let settled = tokio::time::timeout(Duration::from_secs(5), transfer).await???;
    assert_eq!(settled.status, Idle);
    assert!(
        settled.release.is_none() && settled.downloaded_path.is_none() && !settled.sha256_verified
    );
    assert_eq!(f.events.lock().last(), Some(&settled));
    Ok(())
}

#[tokio::test]
async fn changed_settings_discard_silent_results_and_retry_promoted_checks() -> Result<()> {
    for promote in [false, true] {
        let f = Fixture::new().await;
        f.allow_prerelease()?;
        let mut pre = f.release.clone();
        pre["prerelease"] = json!(true);
        let gate = hold_body(&f.server, LIST, json!([pre]).to_string());
        let worker = f.core.clone();
        let silent = tokio::spawn(async move { worker.check_for_updates(true).await });
        f.request_pending().await;
        f.core
            .update_settings(&json!({"includePrereleaseUpdates":false}))?;
        let manual = f.check();
        tokio::pin!(manual);
        if promote {
            assert!(futures_util::poll!(&mut manual).is_pending());
            assert_eq!(f.core.updater.state().status, Checking);
        }
        gate.notify_one();
        let state = silent.await??;
        if promote {
            assert_eq!(manual.await?, state);
            assert_eq!(state.status, Available);
            assert!(!state.release.unwrap().prerelease);
        } else {
            assert_eq!(state.status, Idle);
            assert!(state.release.is_none());
        }
        assert_eq!(f.server.count(LIST), 1);
        assert_eq!(f.server.count(LATEST), usize::from(promote));
        assert!(f
            .events
            .lock()
            .iter()
            .all(|s| s.release.as_ref().is_none_or(|r| !r.prerelease)));
    }
    Ok(())
}

#[test]
fn windows_family_detection_distinguishes_installed_and_development_binaries() {
    use WindowsPackageFamily::*;
    let root = tempfile::tempdir().unwrap();
    let exe = root.path().join("Marisa.exe");
    assert_eq!(WindowsPackageFamily::from_exe(&exe), Msi);
    let packaged = root.path().join("marisa-desktop.exe");
    assert_eq!(WindowsPackageFamily::from_exe(&packaged), Msi);
    for path in [
        "renamed.exe",
        "target/debug/Marisa.exe",
        "target/release/marisa-desktop.exe",
        "target/x86_64-pc-windows-msvc/release/marisa.exe",
    ] {
        assert_eq!(
            WindowsPackageFamily::from_exe(&root.path().join(path)),
            Nsis
        );
    }
    fs::write(root.path().join("uninstall.exe"), "").unwrap();
    assert_eq!(WindowsPackageFamily::from_exe(&exe), Nsis);
    assert_eq!(WindowsPackageFamily::from_exe(&packaged), Nsis);
}

#[tokio::test]
async fn windows_release_preserves_family_and_msi_command_requests_relaunch() -> Result<()> {
    let mut f = Fixture::new().await;
    let msi_name = "Marisa_0.2.0_x64_en-US.msi";
    let mut msi = f.release["assets"][0].clone();
    msi["name"] = json!(msi_name);
    f.release["assets"].as_array_mut().unwrap().insert(0, msi);
    f.server
        .route(LATEST, Response::text(f.release.to_string()));
    for (family, kind) in [
        (WindowsPackageFamily::Nsis, UpdateInstallKind::WindowsNsis),
        (WindowsPackageFamily::Msi, UpdateInstallKind::WindowsMsi),
    ] {
        Arc::get_mut(&mut f.core)
            .unwrap()
            .updater
            .source
            .windows_family = family;
        assert_eq!(selected_asset(&f.check().await?)?.install_kind, kind);
    }
    let command = windows_installer_command(Path::new(msi_name), UpdateInstallKind::WindowsMsi);
    let cmd = command.as_std();
    assert_eq!(cmd.get_program(), "msiexec");
    assert_eq!(
        cmd.get_args().collect::<Vec<_>>(),
        ["/i", msi_name, "/passive", "AUTOLAUNCHAPP=True"]
    );
    let command = windows_installer_command(Path::new(NAME), UpdateInstallKind::WindowsNsis);
    let cmd = command.as_std();
    assert_eq!(cmd.get_program(), NAME);
    assert_eq!(cmd.get_args().collect::<Vec<_>>(), ["/P", "/UPDATE", "/R"]);
    Ok(())
}

#[tokio::test]
async fn cancel_after_successful_transfer_before_commit_wins_for_all_waiters() -> Result<()> {
    let f = Fixture::new().await;
    f.check().await?;
    let updater = &f.core.updater;
    let asset = selected_asset(&updater.state())?.clone();
    let stop = CancellationToken::new();
    let (finished, _) = watch::channel(None);
    updater.inner.lock().download = Some((stop.clone(), finished.clone()));
    // Finish real I/O, then place a cancellation precisely between transfer and its final commit.
    let outcome = updater.transfer(&f.settings, "0.1.0", &asset, &stop).await;
    assert!(outcome.as_ref().unwrap().as_ref().unwrap().is_file());
    let duplicate = f.download();
    let cancel = updater.cancel();
    tokio::pin!(duplicate, cancel);
    assert!(futures_util::poll!(&mut duplicate).is_pending());
    assert!(futures_util::poll!(&mut cancel).is_pending());
    let state = updater.finish_download(&stop, outcome, finished)?;
    assert_eq!(state.status, Available);
    assert!(
        state.progress.is_none()
            && state.downloaded_path.is_none()
            && state.error.is_none()
            && !state.sha256_verified
    );
    assert_eq!(duplicate.await?, state);
    assert_eq!(cancel.await?, state);
    assert!(!f.events.lock().iter().any(|s| s.status == Ready));
    Ok(())
}

#[tokio::test]
async fn manual_checks_share_promoted_request_result_and_state_revisions() -> Result<()> {
    for fails in [false, true] {
        let f = Fixture::new().await;
        let gate = hold_body(
            &f.server,
            LATEST,
            if fails {
                "invalid JSON".into()
            } else {
                f.release.to_string()
            },
        );
        assert_eq!(f.core.updater.state().revision, 0);
        let worker = f.core.clone();
        let silent = tokio::spawn(async move { worker.check_for_updates(true).await });
        f.request_pending().await;
        let first = f.check();
        let second = f.check();
        tokio::pin!(first, second);
        assert!(futures_util::poll!(&mut first).is_pending());
        assert!(futures_util::poll!(&mut second).is_pending());
        let checking = f.core.check_for_updates(true).await?;
        assert_eq!((checking.status, checking.revision), (Checking, 1));
        gate.notify_one();
        let result = silent.await?;
        if fails {
            let error = format!("{:#}", result.unwrap_err());
            assert_eq!(first.await.unwrap_err().to_string(), error);
            assert_eq!(second.await.unwrap_err().to_string(), error);
        } else {
            let available = result?;
            assert_eq!(available.status, Available);
            assert_eq!(first.await?, available);
            assert_eq!(second.await?, available);
            f.download().await?;
        }
        assert_eq!(f.server.count(LATEST), 1);
        for (i, state) in f.events.lock().iter().enumerate() {
            assert_eq!(state.revision, i as u64 + 1);
        }
    }
    Ok(())
}

#[tokio::test]
async fn concurrent_instances_keep_active_stage_and_recent_installer_but_clean_stale_files(
) -> Result<()> {
    let f = Fixture::new().await;
    f.check().await?;
    let gate = hold_body(&f.server, "/installer", CONTENT.into());
    let core = f.core.clone();
    let settings = f.settings.clone();
    let active = tokio::spawn(async move { core.updater.download(&settings).await });
    f.request_pending().await;
    let cache = &f.core.updater.cache;
    let tmp = cache.join("tmp");
    let stage = tokio::time::timeout(Duration::from_secs(5), async {
        loop {
            if let Some(entry) = fs::read_dir(&tmp).unwrap().next() {
                break entry.unwrap().path();
            }
            tokio::task::yield_now().await;
        }
    })
    .await?;
    #[cfg(unix)]
    age_file(&stage, STALE_TEMP_AGE);
    let recent = cache.join("previous.msi");
    fs::write(&recent, "installer in handoff")?;
    let old = cache.join("unused.msi");
    fs::write(&old, "old")?;
    age_file(&old, STALE_INSTALLER_AGE);
    let abandoned = tmp.join("orphan");
    fs::write(&abandoned, "partial")?;
    age_file(&abandoned, STALE_TEMP_AGE);
    let other = Updater::with_source(
        f._root.path(),
        "0.1.0".into(),
        Arc::new(|_, _| Ok(())),
        Source::loopback(f.server.base.parse()?, ("windows", "x64")),
    );
    let mut next = f.release.clone();
    next["assets"][0]["name"] = json!("Marisa_0.3.0_x64-setup.exe");
    next["assets"][0]["browser_download_url"] = json!(format!("{}/other", f.server.base));
    f.server.route("/other", Response::text(CONTENT));
    f.server.route(LATEST, Response::text(next.to_string()));
    other.check(&f.core.settings, false).await?;
    assert_eq!(other.download(&f.settings).await?.status, Ready);
    assert!(stage.is_file() && recent.is_file());
    assert!(!old.exists() && !abandoned.exists());
    gate.notify_one();
    assert_eq!(active.await??.status, Ready);
    assert!(!stage.exists());
    assert!(cache
        .join(digest(CONTENT))
        .join("Marisa_0.3.0_x64-setup.exe")
        .is_file());
    Ok(())
}

#[tokio::test]
async fn opting_out_during_install_verification_invalidates_claim() -> Result<()> {
    let f = Fixture::new().await;
    let enabled = f.allow_prerelease()?;
    f.check().await?;
    f.core.updater.download(&enabled).await?;
    let locked = f.core.updater.lock_cache().await?;
    let install = f.install_update(true, None, None);
    tokio::pin!(install);
    assert!(futures_util::poll!(&mut install).is_pending());
    assert_eq!(f.core.updater.state().status, Verifying);
    f.core
        .update_settings(&json!({"includePrereleaseUpdates":false}))?;
    drop(locked);
    assert!(install
        .await
        .unwrap_err()
        .to_string()
        .contains("superseded"));
    let state = f.core.updater.state();
    assert_eq!(state.status, Idle);
    assert!(state.release.is_none() && state.error.is_none());
    assert!(!f.events.lock().iter().any(|s| s.status == Installing));
    Ok(())
}

#[tokio::test]
async fn proxy_changes_supersede_manual_check_and_unrelated_settings_keep_epoch() -> Result<()> {
    let f = Fixture::new().await;
    let gate = hold_body(&f.server, LATEST, f.release.to_string());
    let worker = f.core.clone();
    let check = tokio::spawn(async move { worker.check_for_updates(false).await });
    f.request_pending().await;
    let epoch = || f.core.updater.inner.lock().settings_epoch;
    let initial = epoch();
    f.core
        .update_settings(&json!({"autoCheckUpdates": false}))?;
    assert_eq!(epoch(), initial);
    f.core
        .update_settings(&json!({"defaultUpstreamProxyUrl":"http://127.0.0.1:1"}))?;
    f.core
        .update_settings(&json!({"defaultUpstreamProxyMode":"custom"}))?;
    assert_eq!(epoch(), initial + 2);
    f.core
        .update_settings(&json!({"defaultUpstreamProxyMode":"direct"}))?;
    let mut new_release = f.release.clone();
    new_release["tag_name"] = json!("v1.0.0");
    f.server
        .route(LATEST, Response::text(new_release.to_string()));
    gate.notify_one();
    assert_eq!(check.await??.release.unwrap().version, "1.0.0");
    assert_eq!(f.server.count(LATEST), 2);
    Ok(())
}

#[tokio::test]
async fn retired_prerelease_transfer_cannot_overwrite_new_stable_check_or_download() -> Result<()> {
    let f = Fixture::new().await;
    let settings = f.allow_prerelease()?;
    assert!(f.check().await?.release.unwrap().prerelease);

    let gate = hold_body(&f.server, LIST, "[]".into());
    let worker = f.core.clone();
    let silent = tokio::spawn(async move { worker.check_for_updates(true).await });
    f.request_pending().await;
    let _hold_transfer = hold_body(&f.server, "/installer", CONTENT.into());
    let retired = f.core.updater.download(&settings);
    tokio::pin!(retired);
    tokio::select! {
        r = &mut retired => panic!("early download completion: {r:?}"),
        () = f.request_pending() => {}
    }

    let stable = f
        .core
        .update_settings(&json!({"includePrereleaseUpdates":false}))?;
    let idle = f.core.updater.state();
    assert_eq!(idle.status, Idle);
    let manual = f.check();
    tokio::pin!(manual);
    assert!(futures_util::poll!(&mut manual).is_pending());
    gate.notify_one();
    let release = manual.await?;
    assert_eq!(silent.await??, release);
    assert_eq!(release.status, Available);
    assert!(!release.release.unwrap().prerelease);
    f.server.route("/installer", Response::text(CONTENT));

    let ready = f.core.updater.download(&stable).await?;
    assert_eq!(ready.status, Ready);
    assert_eq!(retired.await?, idle);
    assert_eq!(f.core.updater.state(), ready);
    assert_eq!(f.events.lock().last(), Some(&ready));
    Ok(())
}

#[tokio::test]
async fn shutdown_rejects_session_prompt_and_terminal_admission() -> Result<()> {
    let f = Fixture::new().await;
    let core = &f.core;
    let project = core
        .db
        .project(None, &json!({"name":"work"}), &ApprovalMode::Ask)?;
    let input = serde_json::from_value(json!({"projectId":project["id"],"scope":"project"}))?;
    let gate = core.pause_work_for_update().await;
    for error in [
        core.create_session(&input).await.unwrap_err(),
        core.open("session").await.err().unwrap(),
        core.prompt("session", "hello", None, Default::default())
            .await
            .unwrap_err(),
        core.open_terminal(crate::db::id(), "folder", 80, 24)
            .await
            .unwrap_err(),
    ] {
        assert_eq!(
            error.to_string(),
            "Marisa is installing an update and restarting"
        );
    }
    assert!(core.db.list(db::Table::Sessions, None)?.is_empty());
    assert_eq!(core.active_work_count(), 0);
    drop(gate);
    core.ensure_accepting_work()?;
    Ok(())
}

fn harmless_command() -> Result<Command> {
    let mut command = Command::new(std::env::current_exe()?);
    command
        .arg("--list")
        .arg("__marisa_update_test__")
        .stdout(std::process::Stdio::null());
    Ok(command)
}

#[cfg(windows)]
pub(super) fn desktop_stub() -> io::Result<tokio::process::Child> {
    // Keep an independent process alive until wait() closes its input pipe.
    Command::new("cmd.exe")
        .args(["/d", "/q"])
        .stdin(Stdio::piped())
        .stdout(Stdio::null())
        .stderr(Stdio::null())
        .kill_on_drop(true)
        .spawn()
}

#[cfg(windows)]
#[tokio::test]
async fn windows_installer_waits_for_desktop_exit_and_keeps_package_locked() -> Result<()> {
    let root = tempfile::tempdir()?;
    let cache = root.path().join("cache with spaces/updates");
    let package = cache.join("hash/Marisa update.msi");
    fs::create_dir_all(package.parent().unwrap())?;
    fs::write(&package, CONTENT)?;
    let started = cache.join("tmp/started");
    let mut desktop = desktop_stub()?;
    let mut installer = Command::new("cmd.exe");
    installer.args(["/d", "/c", "echo installed>started"]);
    windows::spawn_after_exit(
        &package,
        open_installer_guard(root.path())?,
        installer,
        desktop.id().unwrap(),
    )
    .await?;
    tokio::time::sleep(Duration::from_millis(300)).await;
    assert!(desktop.try_wait()?.is_none());
    assert!(!started.exists());
    assert!(installer_active(root.path())?);
    assert!(fs::write(&package, "replacement").is_err());
    desktop.wait().await?;
    tokio::time::timeout(Duration::from_secs(5), async {
        while installer_active(root.path())? {
            tokio::time::sleep(STARTUP_POLL).await;
        }
        io::Result::Ok(())
    })
    .await??;
    assert_eq!(fs::read_to_string(started)?.trim(), "installed");
    fs::write(package, "unlocked")?;
    Ok(())
}

#[cfg(windows)]
#[tokio::test]
async fn windows_abandoned_handoff_releases_guard_without_running_installer() -> Result<()> {
    let root = tempfile::tempdir()?;
    let package = root.path().join("updates/hash/setup.exe");
    fs::create_dir_all(package.parent().unwrap())?;
    fs::write(&package, CONTENT)?;
    let mut installer = Command::new("cmd.exe");
    installer.args(["/d", "/c", "echo installed>started"]);
    let mut waiter = windows::prepare(
        &package,
        open_installer_guard(root.path())?,
        installer,
        std::process::id(),
    )
    .await?;
    drop(waiter.stdin.take());
    let status = tokio::time::timeout(Duration::from_secs(5), waiter.wait()).await??;
    assert!(!status.success());
    assert!(!root.path().join("updates/tmp/started").exists());
    assert!(!installer_active(root.path())?);
    fs::write(package, "unlocked")?;
    Ok(())
}

fn instance_probe(root: &Path) -> Result<fs::File> {
    Ok(fs::File::options()
        .read(true)
        .write(true)
        .open(root.join("instance.lock"))?)
}

#[tokio::test]
async fn windows_restart_requires_exclusive_instance_even_when_forced() -> Result<()> {
    let f = Fixture::new().await;
    let second = Core::new(
        f._root.path().into(),
        f._root.path().into(),
        Arc::new(|_, _| Ok(())),
    )?;
    f.check().await?;
    let ready = f.download().await?;
    for force in [false, true] {
        let result = f.install_update(force, None, None).await?;
        assert_eq!(
            json!(result),
            json!({"started":false,"willRestart":false,
            "blockedByActiveWork":false,"activeWorkCount":0,"blockedByOtherInstance":true})
        );
        let state = f.core.updater.state();
        assert_eq!(state.status, Ready);
        assert_eq!(state.downloaded_path, ready.downloaded_path);
        assert!(state.sha256_verified);
        f.core.ensure_accepting_work()?;
        // The other instance still sees our restored shared lock.
        assert!(!second
            .pause_work_for_update()
            .await
            .try_exclusive_instance()?);
    }
    drop(second);
    let mut claim = f.core.updater.claim_install(&f.settings, None, None)?;
    let result = f
        .core
        .handoff_update(
            &mut claim,
            true,
            harmless_command(),
            f.core.shutdown_services(),
        )
        .await?;
    assert!(result.started && result.will_restart);
    assert!(!result.blocked_by_other_instance);
    assert!(matches!(
        instance_probe(f._root.path())?.try_lock_shared(),
        Err(fs::TryLockError::WouldBlock)
    ));
    assert!(f.core.ensure_accepting_work().is_err());
    Ok(())
}

// Build a native child so both Windows and Unix exercise the normal executable
// lookup, inherited standard handles and process-exit behavior.
fn fixture_binary(root: &Path) -> Result<PathBuf> {
    let source = root.join("fixture.rs");
    let binary = root.join(format!("marisa-agent{}", std::env::consts::EXE_SUFFIX));
    fs::write(
        &source,
        r##"
use std::{env, fs, io, path::Path, process, thread, time::Duration};

fn main() -> io::Result<()> {
    env::set_current_dir(env::current_exe()?.parent().unwrap())?;
    match env::args().nth(1).as_deref() {
        Some("--mode") => {
            let held = fs::File::create("sidecar.lock")?;
            held.lock()?;
            let mut request = String::new();
            io::stdin().read_line(&mut request)?;
            println!(r#"{{"jsonrpc":"2.0","id":"host-1","result":{{"mode":"local-sidecar","agentTools":true,"teamMail":true,"turnIds":true,"codexLogin":true,"serverBash":true,"approvalRecheck":true,"mcp":true,"skillsConfig":true,"modelProxy":true,"networkSettings":true,"marisaDocs":true,"pluginMcp":true,"memoryPlugin":true,"openVikingMemory":true,"sideChatTools":true,"sideChatHistory":true,"historyChunks":true}}}}"#);
            request.clear();
            io::stdin().read_line(&mut request)?;
            assert!(request.contains("runtime.configureNetwork"));
            println!(r#"{{"jsonrpc":"2.0","id":"host-2","result":{{"ok":true}}}}"#);
            io::copy(&mut io::stdin(), &mut io::sink())?;
            if Path::new("unresponsive").exists() {
                thread::sleep(Duration::from_secs(30));
            } else {
                thread::sleep(Duration::from_millis(250));
            }
            // Leave the lock open until the OS tears down this process.
            process::exit(0);
        }
        Some("check-sidecar") => {
            let lock = fs::File::options().read(true).write(true).open("sidecar.lock")?;
            let observation = if lock.try_lock().is_ok() { "exited" } else { "alive" };
            fs::write("observed", observation)?;
        }
        Some("hold-guard") => {
            for _ in 0..200 {
                if Path::new("finish").exists() { break; }
                thread::sleep(Duration::from_millis(50));
            }
            process::exit(1);
        }
        _ => panic!("unexpected fixture command"),
    }
    Ok(())
}
"##,
    )?;
    let output = std::process::Command::new("rustc")
        .arg(&source)
        .arg("-o")
        .arg(&binary)
        .output()?;
    ensure!(
        output.status.success(),
        "Could not build fixture: {}",
        String::from_utf8_lossy(&output.stderr)
    );
    Ok(binary)
}

#[tokio::test]
async fn inherited_installer_guard_rejects_old_and_delays_target_after_core_exit() -> Result<()> {
    let f = Fixture::new().await;
    f.check().await?;
    f.download().await?;
    let root = f._root.path().to_owned();
    let mut child = Command::new(fixture_binary(&root)?);
    child.arg("hold-guard");
    *f.core.updater.installer_command.lock() = Some(child);
    assert!(f.install_update(true, None, None).await?.will_restart);
    drop(f.core);
    assert_eq!(fs::read_to_string(root.join(INSTALL_VERSION))?, "0.2.0");

    let launch = |version: &'static str| {
        let root = root.clone();
        tokio::task::spawn_blocking(move || {
            Core::new_with_version(
                root.clone(),
                root,
                version.into(),
                Arc::new(|_, _| Ok(())),
                None,
            )
        })
    };
    let old = tokio::time::timeout(Duration::from_secs(2), launch("0.1.0")).await??;
    assert_eq!(
        old.err()
            .context("old version started mid-install")?
            .to_string(),
        INSTALL_IN_PROGRESS
    );
    // An unreadable or absent marker must also fail closed, even for the target.
    fs::remove_file(root.join(INSTALL_VERSION))?;
    let unknown = tokio::time::timeout(Duration::from_secs(2), launch("0.2.0")).await??;
    assert_eq!(
        unknown
            .err()
            .context("launched without a target marker")?
            .to_string(),
        INSTALL_IN_PROGRESS
    );
    fs::write(root.join(INSTALL_VERSION), "0.2.0\n")?;

    let mut target = launch("0.2.0");
    assert!(
        tokio::time::timeout(Duration::from_millis(200), &mut target)
            .await
            .is_err()
    );
    fs::write(root.join("finish"), [])?;
    let _core = tokio::time::timeout(Duration::from_secs(5), target).await???;
    assert!(!root.join(INSTALL_VERSION).try_exists()?);
    #[cfg(windows)]
    assert!(fs::read_to_string(root.join(INSTALL_LOCK))?.contains("Installer exited"));
    Ok(())
}

#[tokio::test]
async fn install_update_spawns_only_after_local_sidecar_is_reaped() -> Result<()> {
    check_sidecar_shutdown(false).await
}

#[tokio::test]
async fn install_update_reaps_an_unresponsive_local_sidecar() -> Result<()> {
    check_sidecar_shutdown(true).await
}

async fn check_sidecar_shutdown(unresponsive: bool) -> Result<()> {
    let f = Fixture::new().await;
    let root = f._root.path();
    if unresponsive {
        fs::write(root.join("unresponsive"), [])?;
    }
    let binary = fixture_binary(root)?;
    f.core.node("local", false).await?;
    assert!(root.join("sidecar.lock").is_file());
    f.check().await?;
    f.download().await?;
    let mut installer = Command::new(binary);
    installer.arg("check-sidecar");
    *f.core.updater.installer_command.lock() = Some(installer);
    assert!(f.install_update(true, None, None).await?.will_restart);
    let observation = root.join("observed");
    let observed = tokio::time::timeout(Duration::from_secs(3), async {
        loop {
            if let Ok(value) = fs::read_to_string(&observation) {
                if !value.is_empty() {
                    break value;
                }
            }
            tokio::time::sleep(Duration::from_millis(20)).await;
        }
    })
    .await?;
    assert_eq!(observed, "exited");
    Ok(())
}

#[tokio::test]
async fn spawn_failure_reopens_work_and_restores_shared_instance_lock() -> Result<()> {
    let f = Fixture::new().await;
    f.check().await?;
    f.download().await?;
    let mut claim = f.core.updater.claim_install(&f.settings, None, None)?;
    let missing = Command::new(f._root.path().join("missing-installer"));
    let err = f
        .core
        .handoff_update(&mut claim, true, Ok(missing), f.core.shutdown_services())
        .await
        .unwrap_err();
    assert!(err.to_string().contains("Could not launch"));
    assert!(!f._root.path().join(INSTALL_VERSION).try_exists()?);
    assert!(!installer_active(f._root.path())?);
    f.core.ensure_accepting_work()?;
    let probe = instance_probe(f._root.path())?;
    probe.try_lock_shared()?;
    probe.unlock()?;
    assert!(matches!(
        probe.try_lock(),
        Err(fs::TryLockError::WouldBlock)
    ));
    Ok(())
}

#[tokio::test]
async fn prerelease_opt_out_during_committed_shutdown_still_launches() -> Result<()> {
    let f = Fixture::new().await;
    let enabled = f.allow_prerelease()?;
    f.check().await?;
    f.core.updater.download(&enabled).await?;
    let mut claim = f.core.updater.claim_install(&enabled, None, None)?;
    let result = f
        .core
        .handoff_update(&mut claim, false, harmless_command(), async {
            let committed = f.core.updater.state();
            assert_eq!(committed.status, Installing);
            f.core.shutdown_services().await?;
            let disabled = f
                .core
                .update_settings(&json!({"includePrereleaseUpdates":false}))
                .unwrap();
            assert!(f.core.updater.download(&disabled).await.is_err());
            assert_eq!(f.core.updater.state(), committed);
            Ok(())
        })
        .await?;
    assert!(result.started && result.will_restart);
    assert_eq!(f.core.updater.state().status, Installing);
    Ok(())
}

#[tokio::test]
async fn changed_settings_epoch_before_commit_leaves_verified_install_retryable() -> Result<()> {
    let f = Fixture::new().await;
    f.check().await?;
    let ready = f.download().await?;
    let guard = f.core.updater.lock_cache().await?;
    let install = f.install_update(true, None, None);
    tokio::pin!(install);
    assert!(futures_util::poll!(&mut install).is_pending());
    f.core
        .update_settings(&json!({"defaultUpstreamProxyMode":"system"}))?;
    drop(guard);
    assert!(install
        .await
        .unwrap_err()
        .to_string()
        .contains("superseded"));
    let state = f.core.updater.state();
    assert_eq!(state.status, Ready);
    assert!(state.sha256_verified);
    assert_eq!(state.downloaded_path, ready.downloaded_path);
    f.core.ensure_accepting_work()?;
    Ok(())
}

#[tokio::test]
async fn stable_channel_recovers_from_prerelease_at_latest() -> Result<()> {
    let f = Fixture::new().await;
    let release = |tag: &str, draft, prerelease| json!({"tag_name":tag, "html_url":PAGE, "draft":draft, "prerelease":prerelease, "assets":[]});
    f.server.route(
        LIST,
        Response::text(
            json!([
                release("v1.0.0", true, false),
                release("v0.4.0", false, true),
                release("v0.3.0-rc.1", false, false),
                release("v0.1.5", false, false),
                f.release
            ])
            .to_string(),
        ),
    );
    for latest in [
        release("v0.3.0-rc.1", false, false),
        release("v0.4.0", false, true),
    ] {
        f.server.route(LATEST, Response::text(latest.to_string()));
        let stable = f.check().await?.release.unwrap();
        assert_eq!(stable.version, "0.2.0");
        assert!(!stable.prerelease);
    }
    assert_eq!(f.server.count(LIST), 2);
    Ok(())
}

#[tokio::test]
async fn missing_installed_windows_family_requires_manual_download() -> Result<()> {
    let mut f = Fixture::new().await;
    for (family, other_name) in [
        (WindowsPackageFamily::Nsis, "Marisa_x64.msi"),
        (WindowsPackageFamily::Msi, NAME),
    ] {
        Arc::get_mut(&mut f.core)
            .unwrap()
            .updater
            .source
            .windows_family = family;
        let mut release = f.release.clone();
        release["assets"][0]["name"] = json!(other_name);
        f.server.route(LATEST, Response::text(release.to_string()));
        let state = f.check().await?;
        assert_eq!(state.status, Available);
        assert!(state.release.unwrap().asset.is_none());
        assert!(!state.can_auto_install);
        assert!(f.download().await.is_err());
    }
    Ok(())
}

#[tokio::test]
async fn confirmation_pins_tag_and_digest_without_mutating_ready_on_mismatch() -> Result<()> {
    let f = Fixture::new().await;
    f.check().await?;
    let ready = f.download().await?;
    let sha = digest(CONTENT).to_uppercase();
    let wrong = "1".repeat(64);
    for (tag, hash, reason) in [
        (Some("v0.1.9"), Some(sha.as_str()), "tag"),
        (Some("v0.2.0"), Some(wrong.as_str()), "SHA-256"),
    ] {
        let err = f.install_update(true, tag, hash).await.unwrap_err();
        assert!(err.to_string().contains(reason));
        assert_eq!(f.core.updater.state(), ready);
    }
    let second = Core::new(
        f._root.path().into(),
        f._root.path().into(),
        Arc::new(|_, _| Ok(())),
    )?;
    assert!(
        f.install_update(true, Some("v0.2.0"), Some(&sha))
            .await?
            .blocked_by_other_instance
    );
    drop(second);
    Ok(())
}

#[tokio::test]
async fn silent_ready_checks_preserve_verified_release_until_strictly_newer() -> Result<()> {
    let f = Fixture::new().await;
    f.check().await?;
    let ready = f.download().await?;
    for tag in ["v0.2.0", "v0.2.0+rebuild", "v0.1.9", "v0.1.0"] {
        let mut release = f.release.clone();
        release["tag_name"] = json!(tag);
        release["assets"] = json!([]);
        f.server.route(LATEST, Response::text(release.to_string()));
        let state = f.core.check_for_updates(true).await?;
        assert_eq!(state.status, Ready);
        assert_eq!(state.release, ready.release);
        assert_eq!(state.downloaded_path, ready.downloaded_path);
        assert!(state.sha256_verified && state.can_auto_install);
    }
    let before_error = f.core.updater.state();
    f.server
        .route(LATEST, Response::status("429 Too Many Requests"));
    assert_eq!(f.core.check_for_updates(true).await?, before_error);
    f.server
        .route(LATEST, Response::text(f.release.to_string()));
    f.server.route(
        "/sums",
        Response::text(format!("{} *{NAME}", "1".repeat(64))),
    );
    assert_eq!(f.core.check_for_updates(true).await?, before_error);
    let mut newer = f.release.clone();
    newer["tag_name"] = json!("v0.3.0");
    newer["assets"] = json!([]);
    f.server.route(LATEST, Response::text(newer.to_string()));
    let state = f.core.check_for_updates(true).await?;
    assert_eq!(state.release.unwrap().version, "0.3.0");
    assert_eq!(state.status, Available);
    assert!(state.downloaded_path.is_none());
    assert_eq!(f.server.count(LATEST), 8);
    Ok(())
}

#[tokio::test]
async fn republished_asset_uses_distinct_immutable_paths() -> Result<()> {
    let f = Fixture::new().await;
    let cache = &f.core.updater.cache;
    f.check().await?;
    let first = f.download().await?;
    let original = cache.join(digest(CONTENT)).join(NAME);
    assert_eq!(
        first.downloaded_path.as_deref().map(Path::new),
        Some(original.as_path())
    );
    let _handoff = verified_for_handoff(&original, &digest(CONTENT)).await?;
    let changed = "republished bytes";
    let hash = digest(changed);
    let mut release = f.release.clone();
    release["assets"][0]["digest"] = json!(format!("sha256:{}", hash.to_uppercase()));
    release["assets"][0]["size"] = json!(changed.len());
    f.server.route("/installer", Response::text(changed));
    f.server
        .route("/sums", Response::text(format!("{hash} *{NAME}")));
    f.server.route(LATEST, Response::text(release.to_string()));
    assert_eq!(f.check().await?.status, Available);
    let second = f.download().await?;
    let replacement = cache.join(hash).join(NAME);
    assert_eq!(
        second.downloaded_path.as_deref().map(Path::new),
        Some(replacement.as_path())
    );
    assert_eq!(fs::read_to_string(&original)?, CONTENT);
    assert_eq!(fs::read_to_string(&replacement)?, changed);
    assert_eq!(f.check().await?.status, Ready);
    Ok(())
}

#[tokio::test]
async fn cache_cleanup_respects_hash_directory_age_file_locks_and_handoff_time() -> Result<()> {
    let f = Fixture::new().await;
    f.check().await?;
    f.download().await?;
    let cache = &f.core.updater.cache;
    let keep = digest(CONTENT);
    let kept = cache.join(&keep);
    age_file(&kept.join(NAME), STALE_INSTALLER_AGE);
    age_file(&kept, STALE_INSTALLER_AGE);
    let create_dir = |name: &str| -> Result<PathBuf> {
        let dir = cache.join(digest(name));
        fs::create_dir(&dir)?;
        fs::write(dir.join(NAME), name)?;
        age_file(&dir, STALE_INSTALLER_AGE);
        Ok(dir)
    };
    let stale = create_dir("old")?;
    let busy = create_dir("busy")?;
    let recent = create_dir("recently handed off")?;
    age_file(&stale.join(NAME), STALE_INSTALLER_AGE);
    age_file(&busy.join(NAME), STALE_INSTALLER_AGE);
    let writer = fs::File::open(busy.join(NAME))?;
    writer.lock()?;
    f.core.updater.clean_cache(&keep);
    assert!(!stale.exists());
    for dir in [&kept, &busy, &recent] {
        assert!(dir.join(NAME).is_file());
    }
    drop(writer);
    f.core.updater.clean_cache(&keep);
    assert!(!busy.exists());
    assert!(cache.join("tmp").is_dir());
    Ok(())
}

#[tokio::test]
async fn build_metadata_preserved_in_release_version_for_startup_guard() -> Result<()> {
    let f = Fixture::new().await;
    let mut release = f.release.clone();
    release["tag_name"] = json!("v0.2.0+42");
    f.server.route(LATEST, Response::text(release.to_string()));
    let state = f.check().await?;
    assert_eq!(state.status, Available);
    let info = state.release.expect("release");
    assert_eq!(info.tag_name, "v0.2.0+42");
    assert_eq!(info.version, "0.2.0+42");
    Ok(())
}

#[tokio::test]
async fn install_restart_handoff_releases_web_host_port() -> Result<()> {
    use crate::web_host::{assets::Assets, EventHub, WebHostManager};
    let f = Fixture::new().await;
    let host = WebHostManager::with_credential_key(
        f.core.clone(),
        EventHub::new(),
        Assets::new(Arc::new(|_: &str| None), None)?,
        format!("update-test-{}", uuid::Uuid::new_v4()),
    );
    let addr = std::net::TcpListener::bind(("127.0.0.1", 0))?.local_addr()?;
    host.configure(crate::models::UpdateWebHostConfigInput {
        enabled: true,
        listen_addr: addr.ip().to_string(),
        port: addr.port(),
        password: None,
    })
    .await?;
    assert!(host.install_update(true, None, None).await.is_err());
    assert!(host.status().running);
    f.check().await?;
    f.download().await?;
    *f.core.updater.installer_command.lock() = Some(harmless_command()?);
    let result = host.install_update(true, None, None).await?;
    assert!(result.started && result.will_restart);
    assert!(!host.status().running);
    let _released = tokio::net::TcpListener::bind(addr).await?;
    Ok(())
}
