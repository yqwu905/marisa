mod releases;
#[cfg(test)]
mod tests;
#[cfg(windows)]
mod windows;

use crate::{coordinator::Core, credentials::private_dir, db, models::*, Events};
use anyhow::{ensure, Context, Result};
use parking_lot::Mutex;
use releases::{checked, safe_name, Source};
use ring::digest::{Context as Hash, SHA256};
use std::{
    fs, io,
    path::{Path, PathBuf},
    process::Stdio,
    sync::Arc,
    time::{Duration, Instant, SystemTime},
};
use subtle::ConstantTimeEq;
use tempfile::NamedTempFile;
use tokio::{
    fs::File,
    io::{AsyncReadExt, AsyncWriteExt},
    process::Command,
    sync::watch,
};
use tokio_util::sync::CancellationToken;
use UpdateStatus::*;

const MAX_INSTALLER: u64 = 512 * 1024 * 1024;
const STALE_INSTALLER_AGE: Duration = Duration::from_secs(10 * 60);
const STALE_TEMP_AGE: Duration = Duration::from_secs(24 * 60 * 60);
const EVENT: &str = "marisa://update-status";

pub struct Updater {
    cache: PathBuf,
    source: Source,
    events: Events,
    inner: Mutex<Inner>,
    #[cfg(test)]
    installer_command: Mutex<Option<Command>>,
}

type Completion = Option<Result<UpdateState, String>>;

async fn wait_for_completion(mut done: watch::Receiver<Completion>) -> Result<UpdateState> {
    let result = done.wait_for(Option::is_some).await?;
    result.as_ref().unwrap().clone().map_err(anyhow::Error::msg)
}

struct Check {
    silent: bool,
    revision: u64,
    done: watch::Receiver<Completion>,
}

#[derive(Debug)]
struct InstallClaim {
    path: PathBuf,
    asset: UpdateAssetInfo,
    version: String,
    revision: u64,
    settings_epoch: u64,
}

struct Inner {
    state: UpdateState,
    settings_epoch: u64,
    checking: Option<Check>,
    download: Option<(CancellationToken, watch::Sender<Completion>)>,
}

impl Updater {
    pub fn new(root: &Path, version: String, events: Events) -> Self {
        Self::with_source(root, version, events, Source::github())
    }

    fn with_source(root: &Path, version: String, events: Events, source: Source) -> Self {
        let state = UpdateState {
            revision: 0,
            status: Idle,
            current_version: version,
            repository: source.repo.clone(),
            last_checked_at: None,
            release: None,
            progress: None,
            downloaded_path: None,
            sha256_verified: false,
            can_auto_install: false,
            error: None,
        };
        Self {
            cache: root.join("cache/updates"),
            source,
            events,
            #[cfg(test)]
            installer_command: Mutex::new(None),
            inner: Mutex::new(Inner {
                state,
                settings_epoch: 0,
                checking: None,
                download: None,
            }),
        }
    }

    pub fn state(&self) -> UpdateState {
        self.inner.lock().state.clone()
    }

    // Serialize state and event delivery under the same lock so clients see transitions in order.
    fn publish(&self, state: &mut UpdateState) -> UpdateState {
        state.revision += 1;
        if let Err(error) = (self.events)(EVENT, serde_json::json!(state)) {
            log::warn!("Failed to emit updater status: {error}");
        }
        state.clone()
    }

    pub fn on_settings_updated(&self, settings: &AppSettings) {
        let mut inner = self.inner.lock();
        if inner.state.status == Installing {
            return;
        }
        inner.settings_epoch += 1;
        self.clear_disabled_release(&mut inner, settings);
    }

    fn clear_disabled_release(&self, inner: &mut Inner, settings: &AppSettings) -> bool {
        if inner.state.status == Installing
            || settings.include_prerelease_updates
            || !inner.state.release.as_ref().is_some_and(|r| r.prerelease)
        {
            return false;
        }
        let retired = inner.download.take();
        if let Some((stop, _)) = &retired {
            stop.cancel();
        }
        let s = &mut inner.state;
        s.status = Idle;
        s.release = None;
        s.downloaded_path = None;
        s.sha256_verified = false;
        s.can_auto_install = false;
        s.progress = None;
        s.error = None;
        let idle = self.publish(s);
        if let Some((_, finished)) = retired {
            // Settle the invalidated generation before allowing work on the new channel.
            finished.send_replace(Some(Ok(idle)));
        }
        true
    }

    async fn check(&self, settings: &Mutex<AppSettings>, silent: bool) -> Result<UpdateState> {
        let (finished, done) = watch::channel(None);
        let mut joined = None;
        let (mut request_settings, mut epoch, version) = {
            // Read the settings and generation together, in update_settings' lock order.
            let settings = settings.lock();
            let mut inner = self.inner.lock();
            let Inner {
                state,
                checking,
                download,
                ..
            } = &mut *inner;
            if let Some(check) = checking {
                if silent {
                    return Ok(state.clone());
                }
                if check.silent {
                    check.silent = false;
                    if check.revision == state.revision || state.status == Idle {
                        state.status = Checking;
                        state.error = None;
                        check.revision = self.publish(state).revision;
                    }
                }
                joined = Some(check.done.clone());
            } else {
                if download.is_some()
                    || matches!(state.status, Downloading | Verifying | Installing)
                {
                    return Ok(state.clone());
                }
                if !silent {
                    state.status = Checking;
                    state.error = None;
                    self.publish(state);
                }
                *checking = Some(Check {
                    silent,
                    revision: state.revision,
                    done,
                });
            }
            (
                settings.clone(),
                inner.settings_epoch,
                inner.state.current_version.clone(),
            )
        };
        if let Some(done) = joined {
            return wait_for_completion(done).await;
        }

        loop {
            let release = self.source.latest(&request_settings, &version).await;
            let (can_auto_install, cached) = self.cached_installer(&release).await;
            let settings = settings.lock();
            let mut inner = self.inner.lock();
            let Inner {
                state,
                checking,
                settings_epoch,
                ..
            } = &mut *inner;
            let check = checking.as_mut().unwrap();
            if epoch != *settings_epoch
                && !check.silent
                && (check.revision == state.revision || state.status == Idle)
            {
                request_settings = settings.clone();
                epoch = *settings_epoch;
                if state.status != Checking {
                    state.status = Checking;
                    check.revision = self.publish(state).revision;
                }
                continue;
            }
            let check = checking.take().unwrap();
            let result = if epoch != *settings_epoch || check.revision != state.revision {
                Ok(state.clone())
            } else {
                self.finish_check(state, release, can_auto_install, cached, check.silent)
            };
            finished.send_replace(Some(result.as_ref().cloned().map_err(|e| format!("{e:#}"))));
            return result;
        }
    }

    async fn cached_installer(
        &self,
        release: &Result<Option<UpdateReleaseInfo>>,
    ) -> (bool, Option<PathBuf>) {
        let asset = release
            .as_ref()
            .ok()
            .and_then(|r| r.as_ref())
            .and_then(|r| r.asset.as_ref());
        let Some(asset) = asset.filter(|a| a.install_kind != UpdateInstallKind::Manual) else {
            return (false, None);
        };
        let Ok((sha, path)) = self.installer_path(asset) else {
            return (false, None);
        };
        let cached = verify_file(&path, &sha, false)
            .await
            .is_ok()
            .then_some(path);
        (true, cached)
    }

    fn installer_path(&self, asset: &UpdateAssetInfo) -> Result<(String, PathBuf)> {
        safe_name(&asset.name)?;
        let sha = releases::normalize_hash(
            asset
                .sha256
                .as_deref()
                .context("Missing installer SHA-256")?,
        )?;
        let path = self.cache.join(&sha).join(&asset.name);
        Ok((sha, path))
    }

    fn finish_check(
        &self,
        s: &mut UpdateState,
        release: Result<Option<UpdateReleaseInfo>>,
        can_auto_install: bool,
        cached: Option<PathBuf>,
        silent: bool,
    ) -> Result<UpdateState> {
        match release {
            Ok(release) => {
                if silent && s.status == Ready {
                    let newer = match (&s.release, &release) {
                        (None, Some(_)) => true,
                        (Some(old), Some(new)) => {
                            releases::version(&new.version)? > releases::version(&old.version)?
                        }
                        _ => false,
                    };
                    if !newer {
                        let checked_at = Some(db::now());
                        if s.last_checked_at == checked_at {
                            return Ok(s.clone());
                        }
                        s.last_checked_at = checked_at;
                        return Ok(self.publish(s));
                    }
                }
                s.status = if release.is_some() {
                    Available
                } else {
                    UpToDate
                };
                s.release = release;
                s.last_checked_at = Some(db::now());
                s.can_auto_install = can_auto_install;
                s.downloaded_path = None;
                s.sha256_verified = false;
                s.progress = None;
                s.error = None;
                if let Some(path) = cached {
                    set_ready(s, &path);
                }
                Ok(self.publish(s))
            }
            Err(error)
                if silent && (s.status == Ready || !error.is::<releases::ChecksumConflict>()) =>
            {
                Ok(s.clone())
            }
            Err(error) => {
                s.can_auto_install = false;
                set_error(s, &error);
                self.publish(s);
                Err(error)
            }
        }
    }

    pub async fn download(&self, settings: &AppSettings) -> Result<UpdateState> {
        let stop = CancellationToken::new();
        let (finished, _) = watch::channel(None);
        let action = {
            let mut inner = self.inner.lock();
            ensure!(
                !self.clear_disabled_release(&mut inner, settings),
                "Prerelease updates are disabled"
            );
            if let Some((_, done)) = &inner.download {
                Err(done.subscribe())
            } else {
                let s = &mut inner.state;
                ensure!(
                    matches!(s.status, Available | Ready | Error) && s.can_auto_install,
                    "No installable update is available"
                );
                let asset = selected_asset(s)?.clone();
                safe_name(&asset.name)?;
                s.status = Downloading;
                s.progress = Some(progress(0, nonzero(asset.size_bytes)));
                s.downloaded_path = None;
                s.sha256_verified = false;
                s.error = None;
                let version = s.current_version.clone();
                self.publish(s);
                inner.download = Some((stop.clone(), finished.clone()));
                Ok((asset, version))
            }
        };
        let (asset, version) = match action {
            Ok(start) => start,
            Err(done) => return wait_for_completion(done).await,
        };
        // Cancelling also interrupts a stalled connection, pending headers, or a cached-file read.
        let outcome = tokio::select! {
            biased;
            _ = stop.cancelled() => Ok(None),
            result = self.transfer(settings, &version, &asset, &stop) => result,
        };
        self.finish_download(&stop, outcome, finished)
    }

    fn finish_download(
        &self,
        stop: &CancellationToken,
        outcome: Result<Option<PathBuf>>,
        finished: watch::Sender<Completion>,
    ) -> Result<UpdateState> {
        let mut inner = self.inner.lock();
        // Cancellation and completion linearize on this lock, even after the transfer returned.
        let outcome = if stop.is_cancelled() {
            // Opt-out may already have published Idle and admitted a new stable download.
            if let Some(Ok(idle)) = &*finished.borrow() {
                return Ok(idle.clone());
            }
            Ok(None)
        } else {
            outcome
        };
        inner.download = None;
        let s = &mut inner.state;
        s.progress = None;
        let result = match outcome {
            Ok(None) => {
                s.status = if s.release.is_some() { Available } else { Idle };
                s.downloaded_path = None;
                s.sha256_verified = false;
                s.error = None;
                Ok(self.publish(s))
            }
            Ok(Some(path)) => {
                set_ready(s, &path);
                Ok(self.publish(s))
            }
            Err(error) => {
                set_error(s, &error);
                self.publish(s);
                Err(error)
            }
        };
        finished.send_replace(Some(result.as_ref().cloned().map_err(|e| format!("{e:#}"))));
        result
    }

    pub async fn cancel(&self) -> Result<UpdateState> {
        let rx = {
            let inner = self.inner.lock();
            let Some((stop, done)) = &inner.download else {
                return Ok(inner.state.clone());
            };
            stop.cancel();
            done.subscribe()
        };
        wait_for_completion(rx).await
    }

    async fn transfer(
        &self,
        settings: &AppSettings,
        version: &str,
        asset: &UpdateAssetInfo,
        stop: &CancellationToken,
    ) -> Result<Option<PathBuf>> {
        let (sha, path) = self.installer_path(asset)?;
        ensure!(
            asset.size_bytes <= MAX_INSTALLER,
            "Installer exceeds 512 MiB"
        );
        private_dir(self.cache.parent().context("Missing cache directory")?)?;
        private_dir(&self.cache)?;
        let tmp = self.cache.join("tmp");
        private_dir(&tmp)?;
        if path.exists() {
            let _guard = self.lock_cache().await?;
            if verified_for_handoff(&path, &sha).await.is_ok() {
                self.clean_cache(&sha);
                return Ok(Some(path));
            }
        }
        let client = self.source.client(settings, version)?;
        let mut response = checked(
            client
                .get(self.source.url(&asset.download_url)?)
                .send()
                .await?,
        )?;
        let total = response
            .content_length()
            .or_else(|| nonzero(asset.size_bytes));
        ensure!(
            total.unwrap_or(0) <= MAX_INSTALLER,
            "Installer exceeds 512 MiB"
        );
        let (file, temporary) = NamedTempFile::new_in(&tmp)?.into_parts();
        file.lock()?;
        let mut file = File::from_std(file);
        let mut hash = Hash::new(&SHA256);
        let mut received = 0;
        let mut last = Instant::now();
        while let Some(chunk) = response.chunk().await? {
            if stop.is_cancelled() {
                return Ok(None);
            }
            received += chunk.len() as u64;
            ensure!(received <= MAX_INSTALLER, "Installer exceeds 512 MiB");
            hash.update(&chunk);
            file.write_all(&chunk).await?;
            if last.elapsed() >= Duration::from_millis(150) {
                self.download_progress(stop, |s| s.progress = Some(progress(received, total)));
                last = Instant::now();
            }
        }
        self.download_progress(stop, |s| {
            s.status = Verifying;
            s.progress = Some(progress(received, total));
        });
        verify(hash, &sha)?;
        file.flush().await?;
        file.sync_all().await?;
        let _guard = self.lock_cache().await?;
        file.set_modified(SystemTime::now()).await?;
        drop(file);
        private_dir(&self.cache.join(&sha))?;
        // Another instance may have finalized this same installer during our transfer.
        if verified_for_handoff(&path, &sha).await.is_err() {
            temporary
                .persist(&path)
                .context("Could not save verified installer")?;
        }
        self.clean_cache(&sha);
        Ok(Some(path))
    }

    fn download_progress(&self, stop: &CancellationToken, update: impl FnOnce(&mut UpdateState)) {
        let mut inner = self.inner.lock();
        if !stop.is_cancelled() {
            update(&mut inner.state);
            self.publish(&mut inner.state);
        }
    }

    // Serialize final-path replacements, cache eviction and installer handoffs across processes.
    // Network reads and staging writes proceed independently in tmp/.
    async fn lock_cache(&self) -> Result<std::fs::File> {
        let path = self.cache.with_file_name("updates.lock");
        tokio::task::spawn_blocking(move || -> Result<_> {
            let file = std::fs::File::options()
                .read(true)
                .write(true)
                .create(true)
                .truncate(false)
                .open(path)?;
            file.lock()?;
            Ok(file)
        })
        .await?
    }

    fn clean_cache(&self, keep_sha: &str) {
        let tmp = self.cache.join("tmp");
        if std::fs::symlink_metadata(&tmp).is_ok_and(|m| m.is_dir()) {
            remove_stale_files(&tmp, STALE_TEMP_AGE);
        }
        let Ok(entries) = std::fs::read_dir(&self.cache) else {
            return;
        };
        for entry in entries.flatten() {
            let path = entry.path();
            let Ok(kind) = entry.file_type() else {
                continue;
            };
            if kind.is_file() {
                remove_stale_file(&path, STALE_INSTALLER_AGE);
                continue;
            }
            let name = entry.file_name();
            let Some(hash) = name.to_str() else { continue };
            if !kind.is_dir()
                || hash.eq_ignore_ascii_case(keep_sha)
                || releases::normalize_hash(hash).is_err()
                || !is_stale(&path, STALE_INSTALLER_AGE)
            {
                continue;
            }
            #[cfg(unix)]
            let Ok(_dir_lock) = std::fs::File::open(&path).and_then(|file| {
                file.try_lock()?;
                Ok(file)
            }) else {
                continue;
            };
            // A handoff renews the file's timestamp, even when its directory is old.
            remove_stale_files(&path, STALE_INSTALLER_AGE);
            // A fresh, locked or unrecognized entry keeps the directory alive.
            let _ = std::fs::remove_dir(&path);
        }
    }

    pub fn open_release_page(&self) -> Result<()> {
        let url = self
            .state()
            .release
            .map(|r| r.html_url)
            .unwrap_or_else(|| format!("https://github.com/{}/releases", self.source.repo));
        self.source.page_url(&url)?;
        crate::browser::open(&url).context("Could not open GitHub in the browser")
    }

    fn windows_command(&self, path: &Path, kind: UpdateInstallKind) -> Result<Command> {
        #[cfg(test)]
        if let Some(command) = self.installer_command.lock().take() {
            return Ok(command);
        }
        ensure!(cfg!(windows), "This installer requires Windows");
        Ok(windows_installer_command(path, kind))
    }

    fn claim_install(
        &self,
        settings: &AppSettings,
        expected_tag: Option<&str>,
        expected_sha256: Option<&str>,
    ) -> Result<InstallClaim> {
        let mut inner = self.inner.lock();
        ensure!(
            !self.clear_disabled_release(&mut inner, settings),
            "Prerelease updates are disabled"
        );
        let s = &mut inner.state;
        ensure!(
            s.status == Ready && s.sha256_verified,
            "Update is not verified and ready"
        );
        let asset = selected_asset(s)?.clone();
        if let Some(tag) = expected_tag {
            ensure!(
                s.release.as_ref().is_some_and(|r| r.tag_name == tag),
                "Ready release tag differs from the confirmed tag"
            );
        }
        if let Some(sha) = expected_sha256 {
            ensure!(
                asset
                    .sha256
                    .as_deref()
                    .is_some_and(|a| a.eq_ignore_ascii_case(sha)),
                "Ready installer SHA-256 differs from the confirmed SHA-256"
            );
        }
        let (_, path) = self.installer_path(&asset)?;
        ensure!(
            s.downloaded_path.as_deref().map(Path::new) == Some(&path),
            "Unexpected installer path"
        );
        let version = s
            .release
            .as_ref()
            .context("Missing release")?
            .version
            .clone();
        s.status = Verifying;
        let revision = self.publish(s).revision;
        Ok(InstallClaim {
            path,
            asset,
            version,
            revision,
            settings_epoch: inner.settings_epoch,
        })
    }
}

impl Core {
    pub async fn check_for_updates(&self, silent: bool) -> Result<UpdateState> {
        self.updater.check(&self.settings, silent).await
    }
}

pub(crate) struct DesktopUpdates {
    root: PathBuf,
    pub updater: Updater,
    pub settings: Mutex<AppSettings>,
    instance_lock: Mutex<fs::File>,
}

impl DesktopUpdates {
    pub fn new(root: PathBuf, version: String, events: Events) -> Result<Arc<Self>> {
        private_dir(&root)?;
        let instance_lock = Mutex::new(register_instance(&root, &version)?);
        let updates = Arc::new(Self {
            updater: Updater::new(&root, version, events),
            settings: Mutex::new(crate::coordinator::defaults()),
            root,
            instance_lock,
        });
        updates.refresh_settings()?;
        Ok(updates)
    }

    pub fn refresh_settings(&self) -> Result<()> {
        let mut settings = self.settings.lock();
        let next: AppSettings = match fs::read(self.root.join("settings.json")) {
            Ok(bytes) => serde_json::from_slice(&bytes)?,
            Err(e) if e.kind() == io::ErrorKind::NotFound => crate::coordinator::defaults(),
            Err(e) => return Err(e.into()),
        };
        if settings.include_prerelease_updates != next.include_prerelease_updates
            || settings.default_upstream_proxy_mode != next.default_upstream_proxy_mode
            || settings.default_upstream_proxy_url != next.default_upstream_proxy_url
            || settings.proxy_no_proxy != next.proxy_no_proxy
            || settings.verify_ssl != next.verify_ssl
        {
            self.updater.on_settings_updated(&next);
        }
        *settings = next;
        Ok(())
    }

    pub fn installer(&self) -> Installer<'_> {
        Installer {
            root: &self.root,
            updater: &self.updater,
            settings: &self.settings,
            instance_lock: &self.instance_lock,
        }
    }

    pub async fn check_for_updates(&self, silent: bool) -> Result<UpdateState> {
        self.refresh_settings()?;
        self.updater.check(&self.settings, silent).await
    }

    pub fn start_update_checker(self: &Arc<Self>) {
        let weak = Arc::downgrade(self);
        tokio::spawn(async move {
            tokio::time::sleep(Duration::from_secs(4)).await;
            loop {
                {
                    let Some(core) = weak.upgrade() else { break };
                    if core.settings.lock().auto_check_updates {
                        let _ = core.check_for_updates(true).await;
                    }
                }
                tokio::time::sleep(Duration::from_secs(6 * 60 * 60)).await;
            }
        });
    }
}

pub(crate) struct Installer<'a> {
    root: &'a Path,
    updater: &'a Updater,
    settings: &'a Mutex<AppSettings>,
    instance_lock: &'a Mutex<fs::File>,
}
impl Installer<'_> {
    pub async fn install_update(
        &self,
        expected_tag: Option<&str>,
        expected_sha256: Option<&str>,
    ) -> Result<InstallUpdateResult> {
        let mut claim =
            self.updater
                .claim_install(&self.settings.lock(), expected_tag, expected_sha256)?;
        let result = self.launch_update(&mut claim).await;
        let settings = self.settings.lock();
        let mut inner = self.updater.inner.lock();
        if inner.state.revision == claim.revision {
            match &result {
                Ok(r) if r.will_restart => {}
                Ok(_) => {
                    set_ready(&mut inner.state, &claim.path);
                    if !self.updater.clear_disabled_release(&mut inner, &settings) {
                        self.updater.publish(&mut inner.state);
                    }
                }
                Err(e) => {
                    set_error(&mut inner.state, e);
                    self.updater.publish(&mut inner.state);
                }
            }
        }
        result
    }

    async fn launch_update(&self, claim: &mut InstallClaim) -> Result<InstallUpdateResult> {
        use UpdateInstallKind::*;
        let _cache_guard = self.updater.lock_cache().await?;
        let path = &claim.path;
        let asset = &claim.asset;
        let verified = verified_for_handoff(
            path,
            asset
                .sha256
                .as_deref()
                .context("Missing installer SHA-256")?,
        )
        .await?;
        #[cfg(not(unix))]
        let _verified = verified;
        let command = match asset.install_kind {
            WindowsNsis | WindowsMsi => self.updater.windows_command(path, asset.install_kind),
            MacosDmg => {
                ensure!(cfg!(target_os = "macos"), "This disk image requires macOS");
                let mut cmd = Command::new("open");
                cmd.arg(path);
                Ok(cmd)
            }
            LinuxAppimage | LinuxDeb => {
                ensure!(cfg!(target_os = "linux"), "This package requires Linux");
                #[cfg(unix)]
                if asset.install_kind == LinuxAppimage {
                    use std::os::unix::fs::PermissionsExt;
                    verified
                        .set_permissions(std::fs::Permissions::from_mode(0o755))
                        .await?;
                }
                let mut cmd = Command::new("xdg-open");
                cmd.arg(path.parent().context("Missing installer directory")?);
                Ok(cmd)
            }
            Manual => anyhow::bail!("This release requires manual installation"),
        };
        self.handoff_update(claim, command).await
    }

    async fn handoff_update(
        &self,
        claim: &mut InstallClaim,
        command: Result<Command>,
    ) -> Result<InstallUpdateResult> {
        let will_restart = matches!(
            claim.asset.install_kind,
            UpdateInstallKind::WindowsNsis | UpdateInstallKind::WindowsMsi
        );
        let mut restart = if will_restart {
            Some(DesktopLock {
                instance_lock: self.instance_lock,
                exclusive_instance: false,
                committed: false,
            })
        } else {
            None
        };
        let mut command = {
            let settings = self.settings.lock();
            let mut inner = self.updater.inner.lock();
            ensure!(
                inner.state.revision == claim.revision && inner.state.status == Verifying,
                "Install superseded by update settings"
            );
            ensure!(
                !self.updater.clear_disabled_release(&mut inner, &settings),
                "Prerelease updates are disabled"
            );
            if inner.settings_epoch != claim.settings_epoch {
                set_ready(&mut inner.state, &claim.path);
                self.updater.publish(&mut inner.state);
                anyhow::bail!("Install superseded by update settings");
            }
            if let Some(gate) = &mut restart {
                if !gate.try_exclusive_instance()? {
                    return Ok(InstallUpdateResult {
                        started: false,
                        will_restart: false,
                        blocked_by_active_work: false,
                        active_work_count: 0,
                        blocked_by_other_instance: true,
                    });
                }
            }
            let command = command?;
            inner.state.status = Installing;
            claim.revision = self.updater.publish(&mut inner.state).revision;
            command
        };
        if let Some(gate) = restart {
            spawn_guarded_installer(self.root, claim, command).await?;
            gate.keep_until_exit();
        } else {
            command
                .spawn()
                .context("Could not launch the downloaded update")?;
        }
        Ok(InstallUpdateResult {
            started: true,
            will_restart,
            blocked_by_active_work: false,
            active_work_count: 0,
            blocked_by_other_instance: false,
        })
    }
}

// The cache lock serializes lock upgrades across installers. Each desktop keeps
// its own open file description, so another desktop in this process also counts.
pub(crate) struct DesktopLock<'a> {
    instance_lock: &'a Mutex<fs::File>,
    exclusive_instance: bool,
    committed: bool,
}

impl DesktopLock<'_> {
    pub(crate) fn try_exclusive_instance(&mut self) -> Result<bool> {
        use std::fs::TryLockError;
        let file = self.instance_lock.lock();
        // A forked child may still hold a duplicate until exec. Unlock this
        // instance's file description explicitly before acquiring exclusive access.
        file.unlock()?;
        match file.try_lock() {
            Ok(()) => {
                self.exclusive_instance = true;
                Ok(true)
            }
            Err(error) => {
                file.lock_shared()?;
                match error {
                    TryLockError::WouldBlock => Ok(false),
                    TryLockError::Error(error) => Err(error.into()),
                }
            }
        }
    }

    pub(crate) fn keep_until_exit(mut self) {
        self.committed = true;
    }
}

impl Drop for DesktopLock<'_> {
    fn drop(&mut self) {
        if self.committed {
            return;
        }
        if self.exclusive_instance {
            let file = self.instance_lock.lock();
            if let Err(error) = file.unlock().and_then(|()| file.lock_shared()) {
                log::error!("Could not restore shared instance lock: {error}");
            }
        }
    }
}

const INSTALL_IN_PROGRESS: &str =
    "Marisa update installation is currently in progress; wait for it to finish";
const INSTALL_LOCK: &str = "update-install.lock";
const INSTALL_VERSION: &str = "update-install.version";
const STARTUP_TIMEOUT: Duration = Duration::from_secs(15);
const STARTUP_POLL: Duration = Duration::from_millis(50);

fn clear_install_version(root: &Path) -> io::Result<()> {
    match fs::remove_file(root.join(INSTALL_VERSION)) {
        Err(e) if e.kind() == io::ErrorKind::NotFound => Ok(()),
        result => result,
    }
}

fn installer_active(root: &Path) -> io::Result<bool> {
    // Shared probes can run concurrently. The install guard's exclusive handle alone
    // denies this read on Windows or the shared flock on Unix.
    match fs::File::open(root.join(INSTALL_LOCK)) {
        #[cfg(unix)]
        Ok(file) => match file.try_lock_shared() {
            Ok(()) => Ok(false),
            Err(fs::TryLockError::WouldBlock) => Ok(true),
            Err(fs::TryLockError::Error(e)) => Err(e),
        },
        #[cfg(windows)]
        Ok(_) => Ok(false),
        #[cfg(windows)]
        Err(e) if e.raw_os_error() == Some(32) => Ok(true), // ERROR_SHARING_VIOLATION
        Err(e) if e.kind() == io::ErrorKind::NotFound => Ok(false),
        Err(e) => Err(e),
    }
}

pub(crate) fn register_instance(root: &Path, version: &str) -> Result<fs::File> {
    let instance = fs::File::options()
        .read(true)
        .write(true)
        .create(true)
        .truncate(false)
        .open(root.join("instance.lock"))?;
    let deadline = Instant::now() + STARTUP_TIMEOUT;
    loop {
        let installing = installer_active(root)?;
        if !installing {
            match instance.try_lock_shared() {
                Ok(()) => {
                    // An installer could start between the first probe and registration.
                    // Holding the shared instance lock now prevents another handoff.
                    if !installer_active(root)? {
                        clear_install_version(root)?;
                        return Ok(instance);
                    }
                    instance.unlock()?;
                    continue;
                }
                Err(fs::TryLockError::WouldBlock) => {}
                Err(fs::TryLockError::Error(e)) => return Err(e.into()),
            }
        }
        if !fs::read_to_string(root.join(INSTALL_VERSION)).is_ok_and(|v| v.trim() == version) {
            // Another launch may already have cleaned the marker after installer exit.
            // An exclusive outgoing instance also blocks old launches during shutdown.
            ensure!(installing && !installer_active(root)?, INSTALL_IN_PROGRESS);
            continue;
        }
        ensure!(Instant::now() < deadline, INSTALL_IN_PROGRESS);
        std::thread::sleep(STARTUP_POLL);
    }
}

fn open_installer_guard(root: &Path) -> io::Result<fs::File> {
    let mut options = fs::File::options();
    options.read(true).write(true).create(true).truncate(true);
    let path = root.join(INSTALL_LOCK);
    #[cfg(unix)]
    {
        let guard = options.open(path)?;
        guard.lock()?;
        Ok(guard)
    }
    #[cfg(windows)]
    {
        use std::os::windows::fs::OpenOptionsExt;
        options.share_mode(0);
        // A concurrent startup probe may briefly have the file open.
        let deadline = Instant::now() + STARTUP_TIMEOUT;
        loop {
            match options.open(&path) {
                Err(e) if e.raw_os_error() == Some(32) && Instant::now() < deadline => {
                    std::thread::sleep(STARTUP_POLL);
                }
                result => return result,
            }
        }
    }
}

async fn spawn_guarded_installer(
    root: &Path,
    claim: &InstallClaim,
    command: Command,
) -> Result<()> {
    crate::credentials::atomic(&root.join(INSTALL_VERSION), claim.version.as_bytes())?;
    #[cfg(windows)]
    let result = match open_installer_guard(root) {
        Ok(guard) => windows::spawn(&claim.path, guard, command).await,
        Err(error) => Err(error.into()),
    };
    #[cfg(unix)]
    let result = open_installer_guard(root).and_then(|guard| {
        let mut command = command;
        let child = command
            .stdin(Stdio::from(guard.try_clone()?))
            .stdout(Stdio::null())
            .stderr(Stdio::null())
            .spawn();
        // A concurrently forked PTY can briefly hold a duplicate before exec.
        // Release the shared open-file-description lock on a failed handoff.
        if child.is_err() {
            guard.unlock()?;
        }
        child
    });
    if result.is_err() {
        clear_install_version(root).context("Could not clear the failed installation marker")?;
    }
    result.context("Could not launch the downloaded update")?;
    Ok(())
}

fn is_stale(path: &Path, age: Duration) -> bool {
    std::fs::symlink_metadata(path)
        .and_then(|m| m.modified())
        .ok()
        .and_then(|m| m.elapsed().ok())
        .is_some_and(|elapsed| elapsed >= age)
}

fn remove_stale_files(dir: &Path, age: Duration) {
    if let Ok(entries) = std::fs::read_dir(dir) {
        for entry in entries.flatten() {
            if entry.file_type().is_ok_and(|ty| ty.is_file()) {
                remove_stale_file(&entry.path(), age);
            }
        }
    }
}

fn remove_stale_file(path: &Path, age: Duration) {
    if !is_stale(path, age) {
        return;
    }
    if let Ok(file) = std::fs::File::open(path) {
        if file.try_lock().is_ok() {
            if let Err(e) = std::fs::remove_file(path) {
                log::warn!("Could not remove stale update file: {e}");
            }
        }
    }
}

fn windows_installer_command(path: &Path, kind: UpdateInstallKind) -> Command {
    if kind == UpdateInstallKind::WindowsMsi {
        let mut cmd = Command::new("msiexec");
        cmd.arg("/i")
            .arg(path)
            .args(["/passive", "AUTOLAUNCHAPP=True"]);
        cmd
    } else {
        let mut cmd = Command::new(path);
        cmd.args(["/P", "/UPDATE", "/R"]);
        cmd
    }
}

fn selected_asset(s: &UpdateState) -> Result<&UpdateAssetInfo> {
    let asset = s
        .release
        .as_ref()
        .and_then(|r| r.asset.as_ref())
        .context("Missing release installer")?;
    ensure!(
        asset.install_kind != UpdateInstallKind::Manual && asset.sha256.is_some(),
        "Missing verified installer metadata"
    );
    Ok(asset)
}

fn set_error(state: &mut UpdateState, error: &anyhow::Error) {
    state.status = Error;
    state.progress = None;
    state.downloaded_path = None;
    state.sha256_verified = false;
    state.error = Some(format!("{error:#}"));
}

fn set_ready(state: &mut UpdateState, path: &Path) {
    state.status = Ready;
    state.downloaded_path = Some(path.to_string_lossy().into_owned());
    state.sha256_verified = true;
    state.progress = None;
    state.error = None;
}

fn nonzero(size: u64) -> Option<u64> {
    (size > 0).then_some(size)
}

fn progress(downloaded_bytes: u64, total_bytes: Option<u64>) -> UpdateDownloadProgress {
    let percent = total_bytes
        .and_then(nonzero)
        .map(|n| (100.0 * downloaded_bytes as f64 / n as f64).min(100.0));
    UpdateDownloadProgress {
        downloaded_bytes,
        total_bytes,
        percent,
    }
}

fn verify(hash: Hash, expected: &str) -> Result<()> {
    let expected = hex::decode(expected).context("Invalid installer SHA-256")?;
    ensure!(
        bool::from(hash.finish().as_ref().ct_eq(&expected)),
        "Installer SHA-256 mismatch"
    );
    Ok(())
}

async fn verified_for_handoff(path: &Path, sha: &str) -> Result<File> {
    let file = verify_file(path, sha, true).await?;
    // A cached installer may be arbitrarily old. Renew its cross-instance handoff window.
    file.set_modified(SystemTime::now()).await?;
    Ok(file)
}

async fn verify_file(path: &Path, sha: &str, handoff: bool) -> Result<File> {
    ensure!(
        tokio::fs::symlink_metadata(path.parent().context("Missing installer directory")?)
            .await?
            .is_dir(),
        "Expected a regular installer directory"
    );
    // Reject links and special files. Keep this handle open through the installer handoff.
    ensure!(
        tokio::fs::symlink_metadata(path).await?.is_file(),
        "Expected a regular installer file"
    );
    let mut options = File::options();
    options.read(true);
    #[cfg(windows)]
    {
        options.share_mode(1); // FILE_SHARE_READ denies concurrent writes and replacement.
        if handoff {
            options.access_mode(0x80000000 | 0x100); // GENERIC_READ | FILE_WRITE_ATTRIBUTES
        }
    }
    #[cfg(not(windows))]
    let _ = handoff;
    #[cfg(unix)]
    options.custom_flags(libc::O_NOFOLLOW | libc::O_NONBLOCK);
    let mut file = options.open(path).await?;
    let metadata = file.metadata().await?;
    ensure!(
        metadata.is_file() && metadata.len() <= MAX_INSTALLER,
        "Invalid installer file or size"
    );
    let mut hash = Hash::new(&SHA256);
    let mut buf = vec![0u8; 64 * 1024];
    let mut size = 0;
    loop {
        let len = file.read(&mut buf).await?;
        if len == 0 {
            break;
        }
        size += len as u64;
        ensure!(size <= MAX_INSTALLER, "Installer exceeds 512 MiB");
        hash.update(&buf[..len]);
    }
    verify(hash, sha)?;
    Ok(file)
}
