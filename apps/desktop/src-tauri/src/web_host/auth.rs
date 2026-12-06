use anyhow::{ensure, Context, Result};
use hyper::{header, HeaderMap};
use rand::{rngs::OsRng, RngCore};
use ring::{digest, pbkdf2};
use std::{
    collections::{HashMap, VecDeque},
    net::IpAddr,
    num::NonZeroU32,
    sync::Arc,
    time::{Duration, Instant},
};
use tokio_util::sync::CancellationToken;

pub const VAULT_KEY: &str = "web_host_password";
pub const CLEAR_COOKIE: &str = "marisa_session=; HttpOnly; SameSite=Strict; Path=/; Max-Age=0";
const ITERATIONS: NonZeroU32 = NonZeroU32::new(100_000).unwrap();
const IDLE: Duration = Duration::from_secs(86400);
const LIFETIME: Duration = Duration::from_secs(7 * 86400);
const MAX_FAILURES: usize = 10;
const WINDOW: Duration = Duration::from_secs(300);

pub fn hash_password(password: &str) -> String {
    let mut salt = [0; 16];
    OsRng.fill_bytes(&mut salt);
    let mut hash = [0; 32];
    pbkdf2::derive(
        pbkdf2::PBKDF2_HMAC_SHA256,
        ITERATIONS,
        &salt,
        password.as_bytes(),
        &mut hash,
    );
    format!(
        "pbkdf2-sha256$100000${}${}",
        hex::encode(salt),
        hex::encode(hash)
    )
}

fn decode_hash(stored: &str) -> Result<(Vec<u8>, Vec<u8>)> {
    let parts: Vec<_> = stored.split('$').collect();
    ensure!(
        matches!(parts.as_slice(), ["pbkdf2-sha256", "100000", _, _]),
        "invalid web host credential"
    );
    let salt = hex::decode(parts[2])?;
    let hash = hex::decode(parts[3])?;
    ensure!(
        salt.len() == 16 && hash.len() == 32,
        "invalid web host credential"
    );
    Ok((salt, hash))
}

pub fn verify_password(stored: &str, password: &str) -> bool {
    decode_hash(stored).is_ok_and(|(salt, hash)| {
        pbkdf2::verify(
            pbkdf2::PBKDF2_HMAC_SHA256,
            ITERATIONS,
            &salt,
            password.as_bytes(),
            &hash,
        )
        .is_ok()
    })
}

type Key = [u8; 32];
fn token_key(token: &str) -> Option<Key> {
    let bytes: [u8; 32] = hex::decode(token).ok()?.try_into().ok()?;
    digest::digest(&digest::SHA256, &bytes)
        .as_ref()
        .try_into()
        .ok()
}
pub(super) fn cookie_key(headers: &HeaderMap) -> Option<Key> {
    for value in headers.get_all(header::COOKIE) {
        for kv in value.to_str().ok()?.split(';') {
            if let Some(token) = kv.trim().strip_prefix("marisa_session=") {
                return token_key(token);
            }
        }
    }
    None
}

#[derive(Default)]
pub struct Grant {
    pub revoked: CancellationToken,
}
pub type Identity = Arc<Grant>;
struct Session {
    issued: Instant,
    touched: Instant,
    grant: Identity,
}

#[derive(Default)]
pub struct Auth {
    pub password: Option<String>,
    guest: Identity,
    sessions: HashMap<Key, Session>,
    pending: HashMap<IpAddr, usize>,
    failures: HashMap<IpAddr, VecDeque<Instant>>,
}

impl Auth {
    pub fn revoke_all(&mut self) {
        self.guest.revoked.cancel();
        self.guest = Default::default();
        for (_, s) in self.sessions.drain() {
            s.grant.revoked.cancel();
        }
        self.failures.clear();
    }
    fn expire(&mut self, now: Instant) {
        self.sessions.retain(|_, s| {
            let valid =
                now.duration_since(s.touched) < IDLE && now.duration_since(s.issued) < LIFETIME;
            if !valid {
                s.grant.revoked.cancel();
            }
            valid
        });
    }
    pub fn authenticate(&mut self, headers: &HeaderMap) -> Option<Identity> {
        if self.password.is_none() && !direct_host(headers) {
            return None;
        }
        let now = Instant::now();
        self.expire(now);
        if let Some(s) = cookie_key(headers).and_then(|k| self.sessions.get_mut(&k)) {
            s.touched = now;
            return Some(s.grant.clone());
        }
        self.password.is_none().then(|| self.guest.clone())
    }
    pub fn touch(&mut self, identity: &Identity) {
        let now = Instant::now();
        self.expire(now);
        if let Some(session) = self
            .sessions
            .values_mut()
            .find(|s| Arc::ptr_eq(&s.grant, identity))
        {
            session.touched = now;
        }
    }
    pub fn maintain(&mut self) {
        self.expire(Instant::now());
    }
    pub fn issue(&mut self, ip: IpAddr) -> String {
        self.failures.remove(&ip);
        let now = Instant::now();
        self.expire(now);
        if self.sessions.len() >= 128 {
            if let Some(key) = self
                .sessions
                .iter()
                .min_by_key(|(_, s)| s.issued)
                .map(|(k, _)| *k)
            {
                self.sessions.remove(&key).unwrap().grant.revoked.cancel();
            }
        }
        let mut token = [0; 32];
        OsRng.fill_bytes(&mut token);
        let token = hex::encode(token);
        self.sessions.insert(
            token_key(&token).unwrap(),
            Session {
                issued: now,
                touched: now,
                grant: Default::default(),
            },
        );
        format!("marisa_session={token}; HttpOnly; SameSite=Strict; Path=/; Max-Age=604800")
    }
    pub fn logout(&mut self, headers: &HeaderMap) {
        self.revoke_cookie(cookie_key(headers));
    }
    pub(super) fn revoke_cookie(&mut self, key: Option<Key>) {
        if let Some(s) = key.and_then(|key| self.sessions.remove(&key)) {
            s.grant.revoked.cancel();
        }
    }
    pub fn begin_attempt(&mut self, ip: IpAddr) -> Result<(), u64> {
        if let Some(seconds) = self.retry_after(ip) {
            return Err(seconds);
        }
        let failures = self.failures.get(&ip).map_or(0, VecDeque::len);
        let pending = self.pending.entry(ip).or_default();
        if failures + *pending >= MAX_FAILURES {
            return Err(1);
        }
        *pending += 1;
        Ok(())
    }
    pub fn end_attempt(&mut self, ip: IpAddr) {
        let pending = self.pending.get_mut(&ip).expect("attempt was admitted");
        *pending -= 1;
        if *pending == 0 {
            self.pending.remove(&ip);
        }
    }
    pub fn retry_after(&mut self, ip: IpAddr) -> Option<u64> {
        let now = Instant::now();
        let attempts = self.failures.get_mut(&ip)?;
        attempts.retain(|t| now.duration_since(*t) < WINDOW);
        (attempts.len() >= MAX_FAILURES)
            .then(|| (WINDOW - now.duration_since(attempts[0])).as_secs() + 1)
    }
    pub fn fail(&mut self, ip: IpAddr) {
        if self.failures.len() >= 1024 && !self.failures.contains_key(&ip) {
            if let Some(old) = self
                .failures
                .iter()
                .min_by_key(|(_, t)| t.back().copied())
                .map(|(ip, _)| *ip)
            {
                self.failures.remove(&old);
            }
        }
        self.failures
            .entry(ip)
            .or_default()
            .push_back(Instant::now());
    }
}

pub fn distinct_header<'a>(headers: &'a HeaderMap, name: &str) -> Result<Option<&'a str>> {
    let mut values = headers.get_all(name).iter();
    let first = values.next().map(|v| v.to_str()).transpose()?;
    ensure!(values.next().is_none(), "duplicate header");
    Ok(first)
}

/// In passwordless mode the advertised IP URLs and localhost are trusted browser
/// authorities. Matching Origin to Host alone also matches a rebound DNS name.
pub fn direct_host(headers: &HeaderMap) -> bool {
    let Ok(Some(host)) = distinct_header(headers, "host") else {
        return false;
    };
    let Ok(authority) = host.parse::<hyper::http::uri::Authority>() else {
        return false;
    };
    if host.contains('@') {
        return false;
    }
    let name = authority.host();
    let ip = name
        .strip_prefix('[')
        .and_then(|s| s.strip_suffix(']'))
        .unwrap_or(name);
    name.eq_ignore_ascii_case("localhost") || ip.parse::<IpAddr>().is_ok()
}

pub fn same_origin(headers: &HeaderMap, websocket: bool) -> Result<()> {
    if !websocket {
        ensure!(
            distinct_header(headers, "x-marisa-client")? == Some("web"),
            "missing web client header"
        );
    }
    let Some(origin) = distinct_header(headers, "origin")? else {
        ensure!(!websocket, "missing Origin");
        return Ok(());
    };
    let (scheme, origin_host) = origin.split_once("://").context("invalid Origin")?;
    ensure!(matches!(scheme, "http" | "https"), "invalid Origin");
    let host = distinct_header(headers, "host")?.context("missing Host")?;
    let parse = |s: &str| -> Result<_> {
        let authority: hyper::http::uri::Authority = s.parse()?;
        ensure!(!s.contains('@') && !s.ends_with(':'), "invalid authority");
        let url = reqwest::Url::parse(&format!("{scheme}://{authority}"))?;
        Ok((
            url.host_str().context("missing host")?.to_owned(),
            url.port_or_known_default(),
        ))
    };
    ensure!(parse(origin_host)? == parse(host)?, "cross-origin request");
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn passwords_have_unique_salts_and_fixed_parameters() {
        let first = hash_password(" 測試 ");
        assert_ne!(first, hash_password(" 測試 "));
        assert!(first.starts_with("pbkdf2-sha256$100000$"));
        assert!(verify_password(&first, " 測試 "));
        for invalid in ["", "測試", "wrong"] {
            assert!(!verify_password(&first, invalid));
        }
        assert!(!verify_password(&first.replace("100000", "1"), " 測試 "));
    }

    #[test]
    fn sliding_and_absolute_expiry_and_oldest_eviction_revoke_sockets() {
        let mut auth = Auth {
            password: Some("test".into()),
            ..Auth::default()
        };
        let ip = [127, 0, 0, 1].into();
        let issue = |auth: &mut Auth| {
            let mut h = HeaderMap::new();
            h.insert(
                header::COOKIE,
                auth.issue(ip).split(';').next().unwrap().parse().unwrap(),
            );
            let grant = auth.authenticate(&h).unwrap();
            (h, grant)
        };
        let (h, grant) = issue(&mut auth);
        let key = cookie_key(&h).unwrap();
        auth.sessions.get_mut(&key).unwrap().touched = Instant::now() - IDLE;
        assert!(auth.authenticate(&h).is_none() && grant.revoked.is_cancelled());
        let (h, grant) = issue(&mut auth);
        auth.sessions
            .get_mut(&cookie_key(&h).unwrap())
            .unwrap()
            .issued = Instant::now() - LIFETIME;
        assert!(auth.authenticate(&h).is_none() && grant.revoked.is_cancelled());
        let (h, grant) = issue(&mut auth);
        for _ in 0..128 {
            auth.issue(ip);
        }
        assert_eq!(auth.sessions.len(), 128);
        assert!(auth.authenticate(&h).is_none() && grant.revoked.is_cancelled());
    }
    #[test]
    fn concurrent_attempts_reserve_the_remaining_ip_budget_before_hashing() {
        let mut auth = Auth::default();
        let ip = [127, 0, 0, 1].into();
        for _ in 0..8 {
            auth.fail(ip);
        }
        assert_eq!(auth.begin_attempt(ip), Ok(()));
        assert_eq!(auth.begin_attempt(ip), Ok(()));
        assert_eq!(auth.begin_attempt(ip), Err(1));
        assert_eq!(auth.begin_attempt([127, 0, 0, 2].into()), Ok(()));
        for _ in 0..2 {
            auth.end_attempt(ip);
            auth.fail(ip);
        }
        assert!(auth.begin_attempt(ip).is_err_and(|seconds| seconds >= 299));
    }

    #[test]
    fn origin_checks_authority_and_default_port() {
        for (host, origin, expected) in [
            ("[::1]:80", "http://[::1]", true),
            ("HOST.test:443", "https://host.test", true),
            ("localhost", "http://localhost:8080", false),
            ("host.test", "http://evil@host.test", false),
            ("localhost", "null", false),
            ("host.test", "http://host.test/a", false),
            ("localhost", "ftp://localhost", false),
        ] {
            let mut h = HeaderMap::new();
            h.insert(header::HOST, host.parse().unwrap());
            h.insert(header::ORIGIN, origin.parse().unwrap());
            assert_eq!(same_origin(&h, true).is_ok(), expected, "{host} / {origin}");
        }
    }
}
