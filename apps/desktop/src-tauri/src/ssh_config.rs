//! Discover concrete aliases from the user's OpenSSH configuration.
use crate::models::{AuthMethod, SshConfigDiscoveryResult, SshConfigHostCandidate, SshServer};
use anyhow::{Context, Result};
use regex::Regex;
use std::{
    borrow::Cow,
    collections::{HashMap, HashSet},
    env, fs,
    io::{ErrorKind, Read},
    path::{Component, Path, PathBuf},
};

const MAX_INCLUDE_DEPTH: usize = 16;
const MAX_FILES: usize = 64;
const MAX_FILE_BYTES: u64 = 2 * 1024 * 1024;
const MAX_ALIASES: usize = 512;
const MAX_SECTIONS: usize = 4096;
const MAX_EVAL_STEPS: usize = 500_000;
const MAX_GLOB_ENTRIES: usize = 2048;
const MAX_IDENTITIES_PER_HOST: usize = 64;
const MAX_WARNINGS: usize = 64;
const MAX_VALUE_BYTES: usize = 16 * 1024;
const MAX_RESULT_BYTES: usize = 16 * 1024 * 1024;

#[derive(Default)]
struct Warnings {
    messages: Vec<String>,
    partial: Vec<String>,
    truncated: bool,
}

impl Warnings {
    fn push(&mut self, message: String) {
        if self.messages.contains(&message) {
            return;
        }
        if self.messages.len() == MAX_WARNINGS {
            self.truncated = true;
        } else {
            self.messages.push(message);
        }
    }

    fn partial(&mut self, message: String) {
        if !self.partial.contains(&message) {
            self.partial.push(message);
        }
    }

    fn finish(mut self) -> Vec<String> {
        if self.truncated || self.messages.len() + self.partial.len() > MAX_WARNINGS {
            self.messages
                .truncate(MAX_WARNINGS - self.partial.len() - 1);
            self.messages
                .push(format!("警告超过 {MAX_WARNINGS} 条，已省略其余警告"));
        }
        self.messages.extend(self.partial);
        self.messages
    }
}

pub fn discover_default(existing_servers: &[SshServer]) -> Result<SshConfigDiscoveryResult> {
    let home = dirs::home_dir().context("无法找到用户主目录")?;
    let username = ["USER", "USERNAME"]
        .into_iter()
        .filter_map(|key| env::var(key).ok())
        .find(|user| !user.trim().is_empty());
    discover_from_path(
        &home.join(".ssh").join("config"),
        &home,
        username.as_deref(),
        existing_servers,
    )
}

pub fn discover_from_path(
    config_path: &Path,
    home_dir: &Path,
    default_user: Option<&str>,
    existing_servers: &[SshServer],
) -> Result<SshConfigDiscoveryResult> {
    let mut result = SshConfigDiscoveryResult {
        config_path: config_path.to_string_lossy().into_owned(),
        exists: true,
        hosts: Vec::new(),
        warnings: Vec::new(),
    };
    let mut reader = ConfigReader {
        home_dir,
        include_base: home_dir.join(".ssh"),
        ancestors: Vec::new(),
        file_count: 0,
        file_limit_warned: false,
        aliases: Vec::new(),
        seen_aliases: HashSet::new(),
        host_sections: 0,
        section_count: 0,
        glob_entries_left: MAX_GLOB_ENTRIES,
        warnings: Warnings::default(),
    };
    match fs::metadata(config_path) {
        Err(error) if error.kind() == ErrorKind::NotFound => result.exists = false,
        Err(error) => reader.warn(config_path, error),
        Ok(_) => {
            if let Some(config) = reader.load(config_path, 0) {
                let mut candidates = Vec::new();
                let mut steps_left = MAX_EVAL_STEPS;
                let mut bytes_left = MAX_RESULT_BYTES;
                let local_user = default_user.filter(|user| !user.trim().is_empty());
                for alias in &reader.aliases {
                    let mut options = HostOptions::default();
                    if !config.evaluate(alias, local_user, &mut options, &mut steps_left) {
                        reader.warnings.partial(format!(
                            "SSH 配置超过最大求值步数 {MAX_EVAL_STEPS}，仅显示部分结果"
                        ));
                        break;
                    }
                    if let Some((order, source)) = options.declaration {
                        let Some(candidate) = options.candidate(
                            alias,
                            source,
                            home_dir,
                            local_user,
                            existing_servers,
                            &mut bytes_left,
                        ) else {
                            reader.warnings.partial(format!(
                                "SSH 配置发现结果超过 {MAX_RESULT_BYTES} 字节，\
                                 仅显示部分结果"
                            ));
                            break;
                        };
                        candidates.push((order, candidate));
                    }
                }
                candidates.sort_unstable_by_key(|(order, _)| *order);
                result.hosts = candidates
                    .into_iter()
                    .map(|(_, candidate)| candidate)
                    .collect();
            }
        }
    }
    result.warnings = reader.warnings.finish();
    Ok(result)
}

pub(crate) fn expand_home(path: &str, home: &Path) -> PathBuf {
    match path.strip_prefix("~/").or_else(|| path.strip_prefix("~\\")) {
        Some(relative) => home.join(relative),
        None if path == "~" => home.to_path_buf(),
        None => path.into(),
    }
}

struct ConfigReader<'a> {
    home_dir: &'a Path,
    include_base: PathBuf,
    ancestors: Vec<PathBuf>,
    file_count: usize,
    file_limit_warned: bool,
    aliases: Vec<String>,
    seen_aliases: HashSet<String>,
    host_sections: usize,
    section_count: usize,
    glob_entries_left: usize,
    warnings: Warnings,
}

impl ConfigReader<'_> {
    fn warn(&mut self, path: &Path, reason: impl std::fmt::Display) {
        self.warnings.push(format!("{}：{reason}", path.display()));
    }

    fn reserve_section(&mut self) -> bool {
        if self.section_count == MAX_SECTIONS {
            self.warnings.partial(format!(
                "SSH 配置超过最大段数 {MAX_SECTIONS}，仅显示部分结果"
            ));
            return false;
        }
        self.section_count += 1;
        true
    }

    fn record_aliases(&mut self, patterns: &[String]) {
        for alias in patterns.iter().filter(|alias| is_alias(alias)) {
            if self.seen_aliases.contains(alias) {
                continue;
            }
            if self.aliases.len() == MAX_ALIASES {
                self.warnings.partial(format!(
                    "SSH 配置超过最大 Host 别名数 {MAX_ALIASES}，仅显示部分结果"
                ));
                break;
            }
            self.aliases.push(alias.clone());
            self.seen_aliases.insert(alias.clone());
        }
    }

    fn load(&mut self, path: &Path, depth: usize) -> Option<ConfigFile> {
        if self.section_count == MAX_SECTIONS {
            self.reserve_section();
            return None;
        }
        let canonical = match fs::canonicalize(path) {
            Ok(canonical) => canonical,
            Err(error) if error.kind() == ErrorKind::NotFound => return None,
            Err(error) => {
                self.warn(path, error);
                return None;
            }
        };
        if depth > MAX_INCLUDE_DEPTH {
            self.warn(
                path,
                format!("Include 超过最大嵌套深度 {MAX_INCLUDE_DEPTH}"),
            );
            return None;
        }
        if self.ancestors.contains(&canonical) {
            self.warn(path, "已跳过循环 Include");
            return None;
        }
        if self.file_count == MAX_FILES {
            if !self.file_limit_warned {
                self.warn(path, format!("SSH 配置超过最大文件数 {MAX_FILES}"));
                self.file_limit_warned = true;
            }
            return None;
        }
        self.file_count += 1;
        let contents = match read_config_file(&canonical) {
            Ok(contents) => contents,
            Err(error) => {
                self.warn(path, format!("{error:#}"));
                return None;
            }
        };
        self.ancestors.push(canonical);
        let config = self.parse(path, &contents, depth);
        self.ancestors.pop();
        Some(config)
    }

    fn parse(&mut self, path: &Path, contents: &str, depth: usize) -> ConfigFile {
        let mut sections = Vec::new();
        self.reserve_section();
        let mut section = Section::new(Scope::Always);
        for line in contents.lines() {
            let Some((keyword, value)) = split_directive(line) else {
                continue;
            };
            let oversized = keyword != "host" && value.len() > MAX_VALUE_BYTES;
            if oversized {
                self.warnings.partial(format!(
                    "SSH 配置参数超过 {MAX_VALUE_BYTES} 字节，已跳过，\
                     仅显示部分结果"
                ));
            }
            if matches!(keyword.as_str(), "host" | "match") {
                if !self.reserve_section() {
                    break;
                }
                let scope = match (!oversized).then(|| arguments(value)).flatten() {
                    Some(mut args) if keyword == "host" => {
                        let previous_len = args.len();
                        args.retain(|arg| arg.len() <= MAX_VALUE_BYTES);
                        if args.len() != previous_len {
                            self.warnings.partial(format!(
                                "SSH 配置参数超过 {MAX_VALUE_BYTES} 字节，已跳过，\
                                 仅显示部分结果"
                            ));
                        }
                        self.record_aliases(&args);
                        let order = self.host_sections;
                        self.host_sections += 1;
                        Scope::Host(args, order)
                    }
                    Some(args) => parse_match(args),
                    None => {
                        if !oversized {
                            self.warn(path, format!("{keyword} 参数中的引号未闭合"));
                        }
                        Scope::Never
                    }
                };
                sections.push(section);
                section = Section::new(scope);
                continue;
            }
            if let Scope::UnsupportedMatch {
                affects_connection, ..
            } = &mut section.scope
            {
                if matches!(
                    keyword.as_str(),
                    "hostname"
                        | "port"
                        | "user"
                        | "identityfile"
                        | "pubkeyauthentication"
                        | "passwordauthentication"
                        | "proxyjump"
                        | "proxycommand"
                        | "include"
                ) {
                    *affects_connection = true;
                    self.warnings
                        .push("静态发现已跳过含连接或认证配置的动态或不支持的 Match 块".into());
                }
                continue;
            }
            if oversized || matches!(section.scope, Scope::Never) {
                continue;
            }
            if keyword == "proxycommand" {
                let value = value.trim_end();
                if !value.is_empty() && !value.starts_with('#') {
                    section
                        .entries
                        .push(Directive::Proxy(Proxy::Command, value.to_owned()));
                }
                continue;
            }
            let Some(args) = arguments(value) else {
                self.warn(path, format!("{keyword} 参数中的引号未闭合"));
                continue;
            };
            if keyword == "include" {
                if self.section_count == MAX_SECTIONS {
                    self.reserve_section();
                    continue;
                }
                let mut files = Vec::new();
                for pattern in args {
                    let expanded = match expand_env(&pattern, self.home_dir) {
                        Ok(value) => expand_home(&value, self.home_dir),
                        Err(error) => {
                            self.warn(path, format!("Include {error}"));
                            continue;
                        }
                    };
                    let absolute = self.include_base.join(expanded);
                    for path in
                        expand_glob(&absolute, &mut self.glob_entries_left, &mut self.warnings)
                    {
                        if let Some(file) = self.load(&path, depth + 1) {
                            files.push(file);
                        }
                        if self.file_limit_warned {
                            break;
                        }
                    }
                    if self.file_limit_warned {
                        break;
                    }
                }
                section.entries.push(Directive::Include(files));
            } else if let Some(value) = args.into_iter().next().filter(|arg| !arg.is_empty()) {
                let directive = match keyword.as_str() {
                    "hostname" => Directive::Value(Setting::HostName, value),
                    "user" => Directive::Value(Setting::User, value),
                    "port" => Directive::Value(Setting::Port, value),
                    "pubkeyauthentication" => Directive::Value(Setting::PubkeyAuth, value),
                    "passwordauthentication" => Directive::Value(Setting::PasswordAuth, value),
                    "identityfile" => Directive::Identity(value),
                    "proxyjump" => Directive::Proxy(Proxy::Jump, value),
                    _ => continue,
                };
                section.entries.push(directive);
            }
        }
        sections.push(section);
        ConfigFile {
            path: path.to_owned(),
            sections,
        }
    }
}

fn read_config_file(path: &Path) -> Result<String> {
    let metadata = fs::metadata(path).context("无法读取 SSH 配置文件")?;
    anyhow::ensure!(metadata.is_file(), "SSH 配置路径不是普通文件");
    anyhow::ensure!(metadata.len() <= MAX_FILE_BYTES, "SSH 配置文件超过 2 MiB");
    let mut bytes = Vec::new();
    fs::File::open(path)
        .context("无法打开 SSH 配置文件")?
        .take(MAX_FILE_BYTES + 1)
        .read_to_end(&mut bytes)
        .context("无法读取 SSH 配置文件")?;
    anyhow::ensure!(
        bytes.len() as u64 <= MAX_FILE_BYTES,
        "SSH 配置文件超过 2 MiB"
    );
    String::from_utf8(bytes).context("SSH 配置文件不是有效的 UTF-8 文本")
}

fn split_directive(line: &str) -> Option<(String, &str)> {
    let line = line.trim_start();
    if line.is_empty() || line.starts_with('#') {
        return None;
    }
    let end = line
        .find(|ch: char| ch.is_ascii_whitespace() || ch == '=')
        .unwrap_or(line.len());
    let value = line[end..].trim_start();
    Some((
        line[..end].to_ascii_lowercase(),
        value.strip_prefix('=').unwrap_or(value).trim_start(),
    ))
}

fn arguments(value: &str) -> Option<Vec<String>> {
    let mut chars = value.chars().peekable();
    let mut args = Vec::new();
    while let Some(ch) = chars.peek() {
        if ch.is_ascii_whitespace() {
            chars.next();
            continue;
        }
        if *ch == '#' {
            break;
        }
        let mut arg = String::new();
        let mut quote = None;
        while let Some(ch) = chars.next() {
            match (quote, ch) {
                (Some(open), ch) if ch == open => quote = None,
                (None, '"' | '\'') => quote = Some(ch),
                (Some('"'), '\\') if matches!(chars.peek(), Some('"' | '\\')) => {
                    arg.push(chars.next()?);
                }
                (None, '\\')
                    if chars.peek().is_some_and(|next| {
                        next.is_ascii_whitespace() || matches!(next, '"' | '\'' | '\\')
                    }) =>
                {
                    arg.push(chars.next()?);
                }
                (None, ch) if ch.is_ascii_whitespace() => break,
                (_, ch) => arg.push(ch),
            }
        }
        if quote.is_some() {
            return None;
        }
        args.push(arg);
    }
    Some(args)
}

fn expand_env<'a>(value: &'a str, home: &Path) -> Result<Cow<'a, str>, String> {
    if !value.contains("${") {
        return Ok(Cow::Borrowed(value));
    }
    let mut remaining = value;
    let mut expanded = String::new();
    while let Some((prefix, variable)) = remaining.split_once("${") {
        let (name, suffix) = variable
            .split_once('}')
            .ok_or_else(|| "环境变量引用缺少右花括号".to_owned())?;
        push_expanded(&mut expanded, prefix)?;
        if name == "HOME" {
            push_expanded(&mut expanded, &home.to_string_lossy())?;
        } else {
            match env::var(name) {
                Ok(value) => push_expanded(&mut expanded, &value)?,
                Err(_) => return Err(format!("无法解析环境变量 ${{{name}}}")),
            }
        }
        remaining = suffix;
    }
    push_expanded(&mut expanded, remaining)?;
    Ok(Cow::Owned(expanded))
}

fn push_expanded(output: &mut String, value: &str) -> Result<(), String> {
    if value.len() > MAX_VALUE_BYTES - output.len() {
        return Err(format!("展开后的参数超过 {MAX_VALUE_BYTES} 字节"));
    }
    output.push_str(value);
    Ok(())
}

fn is_alias(token: &str) -> bool {
    !token.is_empty() && !token.starts_with(['!', '#']) && !token.contains(['*', '?'])
}

struct ConfigFile {
    path: PathBuf,
    sections: Vec<Section>,
}

struct Section {
    scope: Scope,
    entries: Vec<Directive>,
}

impl Section {
    fn new(scope: Scope) -> Self {
        Self {
            scope,
            entries: Vec::new(),
        }
    }
}

enum Scope {
    Always,
    Host(Vec<String>, usize),
    Match(Vec<MatchClause>),
    UnsupportedMatch {
        clauses: Vec<MatchClause>,
        affects_connection: bool,
    },
    Never,
}

struct MatchClause {
    subject: MatchSubject,
    negated: bool,
    patterns: Vec<String>,
}

enum MatchSubject {
    Host,
    OriginalHost,
    User,
    LocalUser,
}

fn parse_match(args: Vec<String>) -> Scope {
    if let [arg] = args.as_slice() {
        match arg.to_ascii_lowercase().as_str() {
            "all" => return Scope::Always,
            "!all" => return Scope::Never,
            _ => {}
        }
    }
    // Retain static clauses in dynamic blocks to identify affected aliases.
    let mut clauses = Vec::new();
    let mut unsupported = false;
    let mut second_pass = false;
    let mut args = args.into_iter();
    while let Some(arg) = args.next() {
        let (keyword, inline_value) = arg
            .split_once('=')
            .map_or((arg.as_str(), None), |(key, value)| (key, Some(value)));
        let keyword = keyword.to_ascii_lowercase();
        let negated = keyword.starts_with('!');
        let subject = match keyword.strip_prefix('!').unwrap_or(&keyword) {
            "host" => MatchSubject::Host,
            "originalhost" => MatchSubject::OriginalHost,
            "user" => MatchSubject::User,
            "localuser" => MatchSubject::LocalUser,
            "exec" | "command" | "localnetwork" | "tagged" | "version" => {
                unsupported = true;
                if inline_value.is_none_or(str::is_empty) {
                    args.next();
                }
                continue;
            }
            "all" => {
                unsupported = true;
                continue;
            }
            "canonical" | "final" => {
                unsupported = true;
                second_pass = true;
                continue;
            }
            _ => {
                // The argument count of an unknown criterion is also unknown.
                unsupported = true;
                break;
            }
        };
        let value = match inline_value {
            Some(value) if !value.is_empty() => Some(value.to_owned()),
            _ => args.next(),
        };
        let Some(value) = value.filter(|value| !value.is_empty()) else {
            unsupported = true;
            break;
        };
        clauses.push(MatchClause {
            subject,
            negated,
            patterns: value.split(',').map(str::to_owned).collect(),
        });
    }
    if unsupported || clauses.is_empty() {
        if second_pass {
            // Canonical/final Match blocks re-evaluate `host` and `user` on a second pass
            // after later HostName/User directives, so pass-1 host/user checks cannot rule
            // out an alias safely. OriginalHost and LocalUser remain invariant across passes.
            clauses.retain(|clause| {
                matches!(
                    clause.subject,
                    MatchSubject::OriginalHost | MatchSubject::LocalUser
                )
            });
        }
        Scope::UnsupportedMatch {
            clauses,
            affects_connection: false,
        }
    } else {
        Scope::Match(clauses)
    }
}

enum Directive {
    Include(Vec<ConfigFile>),
    Value(Setting, String),
    Identity(String),
    Proxy(Proxy, String),
}

#[derive(Clone, Copy, PartialEq, Eq, Hash)]
enum Setting {
    HostName,
    User,
    Port,
    PubkeyAuth,
    PasswordAuth,
}

#[derive(Clone, Copy)]
enum Proxy {
    Jump,
    Command,
}

impl ConfigFile {
    fn evaluate<'a>(
        &'a self,
        alias: &str,
        local_user: Option<&str>,
        options: &mut HostOptions<'a>,
        steps_left: &mut usize,
    ) -> bool {
        for section in &self.sections {
            if !consume_budget(steps_left, 1) {
                return false;
            }
            let active = match &section.scope {
                Scope::Always => true,
                Scope::Host(patterns, section_order) => {
                    if !consume_budget(steps_left, patterns.len()) {
                        return false;
                    }
                    let Some(active) = pattern_list_matches(patterns, alias, false, steps_left)
                    else {
                        return false;
                    };
                    if active && options.declaration.is_none() {
                        if let Some(index) = patterns.iter().position(|pattern| pattern == alias) {
                            options.declaration = Some(((*section_order, index), &self.path));
                        }
                    }
                    active
                }
                Scope::Match(clauses)
                | Scope::UnsupportedMatch {
                    clauses,
                    affects_connection: true,
                } => {
                    let unsupported = matches!(section.scope, Scope::UnsupportedMatch { .. });
                    let mut active = true;
                    for clause in clauses {
                        if !consume_budget(steps_left, clause.patterns.len()) {
                            return false;
                        }
                        match clause.matches(alias, local_user, options, steps_left, unsupported) {
                            Some(true) => {}
                            Some(false) => {
                                active = false;
                                break;
                            }
                            None => return false,
                        }
                    }
                    if active && unsupported {
                        options.skipped_dynamic_match = true;
                    }
                    active && !unsupported
                }
                Scope::UnsupportedMatch { .. } | Scope::Never => false,
            };
            if !active {
                continue;
            }
            for entry in &section.entries {
                if !consume_budget(steps_left, 1) {
                    return false;
                }
                match entry {
                    Directive::Include(files) => {
                        // Each file has its own sections. Entering it requires a match
                        // on the enclosing section, which resumes after the Include.
                        for file in files {
                            if !file.evaluate(alias, local_user, options, steps_left) {
                                return false;
                            }
                        }
                    }
                    Directive::Value(setting, value) => {
                        options.values.entry(*setting).or_insert(value);
                    }
                    Directive::Identity(path) => {
                        if path.eq_ignore_ascii_case("none") {
                            options.identity_none = true;
                        } else {
                            options.identities.push(path);
                        }
                    }
                    Directive::Proxy(kind, value) => {
                        // OpenSSH uses whichever proxy directive is set first.
                        options.proxy.get_or_insert((*kind, value));
                    }
                }
            }
        }
        true
    }
}

fn consume_budget(steps_left: &mut usize, count: usize) -> bool {
    let Some(remaining) = steps_left.checked_sub(count) else {
        return false;
    };
    *steps_left = remaining;
    true
}

impl MatchClause {
    fn matches(
        &self,
        alias: &str,
        local_user: Option<&str>,
        options: &HostOptions<'_>,
        steps_left: &mut usize,
        allow_unknown_user: bool,
    ) -> Option<bool> {
        let matches = match self.subject {
            MatchSubject::Host => {
                if let Some(value) = options.values.get(&Setting::HostName) {
                    if value.contains('%') && !consume_budget(steps_left, value.len()) {
                        return None;
                    }
                }
                let host = options
                    .hostname(alias, |_| {})
                    .unwrap_or(Cow::Borrowed(alias));
                pattern_list_matches(&self.patterns, &host, true, steps_left)?
            }
            MatchSubject::OriginalHost => {
                pattern_list_matches(&self.patterns, alias, true, steps_left)?
            }
            MatchSubject::User | MatchSubject::LocalUser => {
                let user = match self.subject {
                    MatchSubject::User => {
                        options.values.get(&Setting::User).copied().or(local_user)
                    }
                    _ => local_user,
                };
                match user {
                    Some(user) => pattern_list_matches(&self.patterns, user, false, steps_left)?,
                    None => return Some(allow_unknown_user || self.negated),
                }
            }
        };
        Some(matches != self.negated)
    }
}

fn pattern_list_matches(
    patterns: &[String],
    value: &str,
    ignore_case: bool,
    steps_left: &mut usize,
) -> Option<bool> {
    let mut positive = false;
    for pattern in patterns {
        if let Some(negated) = pattern.strip_prefix('!') {
            if wildcard_matches(negated, value, ignore_case, steps_left)? {
                return Some(false);
            }
        } else if wildcard_matches(pattern, value, ignore_case, steps_left)? {
            positive = true;
        }
    }
    Some(positive)
}

fn wildcard_matches(
    mut pattern: &str,
    mut value: &str,
    ignore_case: bool,
    steps_left: &mut usize,
) -> Option<bool> {
    if pattern == "*" {
        return Some(true);
    }
    if !pattern.contains(['*', '?']) {
        return Some(if ignore_case {
            pattern.eq_ignore_ascii_case(value)
        } else {
            pattern == value
        });
    }
    let mut star = None;
    while let Some(ch) = value.chars().next() {
        if !consume_budget(steps_left, 1) {
            return None;
        }
        if let Some(after_star) = pattern.strip_prefix('*') {
            pattern = after_star;
            star = Some((after_star, value));
        } else if let Some(first) = pattern.chars().next().filter(|first| {
            *first == '?' || *first == ch || (ignore_case && first.eq_ignore_ascii_case(&ch))
        }) {
            pattern = &pattern[first.len_utf8()..];
            value = &value[ch.len_utf8()..];
        } else if let Some((after_star, previous)) = star {
            let first = previous.chars().next()?;
            value = &previous[first.len_utf8()..];
            pattern = after_star;
            star = Some((after_star, value));
        } else {
            return Some(false);
        }
    }
    Some(pattern.bytes().all(|ch| ch == b'*'))
}

fn expand_glob(pattern: &Path, entries_left: &mut usize, warnings: &mut Warnings) -> Vec<PathBuf> {
    let mut paths = vec![PathBuf::new()];
    for component in pattern.components() {
        let Component::Normal(part) = component else {
            for path in &mut paths {
                path.push(component);
            }
            continue;
        };
        let Some(text) = part.to_str().filter(|part| part.contains(['*', '?', '['])) else {
            for path in &mut paths {
                path.push(part);
            }
            continue;
        };
        // Reserve one probe for each read_dir, including empty or missing directories.
        if !reserve_glob_work(entries_left, paths.len(), warnings) {
            return Vec::new();
        }
        let regex = match glob_regex(text) {
            Ok(regex) => regex,
            Err(error) => {
                warnings.push(format!(
                    "无效的 Include 模式 {}：{error}",
                    pattern.display()
                ));
                return Vec::new();
            }
        };
        let match_dotfiles = text.starts_with('.');
        let mut matches = Vec::new();
        for path in paths {
            match fs::read_dir(&path) {
                Ok(entries) => {
                    for entry in entries {
                        if !reserve_glob_work(entries_left, 1, warnings) {
                            // Directory iteration order is unspecified. Skip this
                            // expansion rather than loading an arbitrary subset.
                            return Vec::new();
                        }
                        match entry {
                            Ok(entry) => {
                                let name = entry.file_name();
                                if name.to_str().is_some_and(|name| {
                                    (match_dotfiles || !name.starts_with('.'))
                                        && regex.is_match(name)
                                }) {
                                    matches.push(entry.path());
                                }
                            }
                            Err(error) => {
                                warnings.push(format!("无法读取 {}：{error}", path.display()))
                            }
                        }
                    }
                }
                Err(error)
                    if matches!(error.kind(), ErrorKind::NotFound | ErrorKind::NotADirectory) => {}
                Err(error) => warnings.push(format!("无法读取 {}：{error}", path.display())),
            }
        }
        paths = matches;
        if paths.is_empty() {
            break;
        }
    }
    paths.sort_by(|a, b| a.as_os_str().cmp(b.as_os_str()));
    paths
}

fn reserve_glob_work(entries_left: &mut usize, count: usize, warnings: &mut Warnings) -> bool {
    if consume_budget(entries_left, count) {
        return true;
    }
    warnings.partial(format!(
        "Include 探测目录和遍历条目超过上限 {MAX_GLOB_ENTRIES}，仅显示部分结果"
    ));
    false
}

fn glob_regex(component: &str) -> Result<Regex, regex::Error> {
    let mut expression = String::from(r"(?s)\A");
    let mut remaining = component;
    while let Some(ch) = remaining.chars().next() {
        remaining = &remaining[ch.len_utf8()..];
        match ch {
            '*' => expression.push_str(".*"),
            '?' => expression.push('.'),
            '[' => {
                let body = remaining.strip_prefix('!').unwrap_or(remaining);
                let after_leading_bracket = body.strip_prefix(']').unwrap_or(body);
                if let Some(end) = after_leading_bracket.find(']') {
                    let end = body.len() - after_leading_bracket.len() + end;
                    expression.push('[');
                    if body.len() != remaining.len() {
                        expression.push('^');
                    }
                    for ch in body[..end].chars() {
                        if ch == '-' {
                            expression.push(ch);
                        } else {
                            push_regex_literal(&mut expression, ch);
                        }
                    }
                    expression.push(']');
                    remaining = &body[end + 1..];
                } else {
                    push_regex_literal(&mut expression, ch);
                }
            }
            ch => push_regex_literal(&mut expression, ch),
        }
    }
    expression.push_str(r"\z");
    Regex::new(&expression)
}

fn push_regex_literal(output: &mut String, ch: char) {
    if r"\.+*?()|[]{}^$#&-~".contains(ch) {
        output.push('\\');
    }
    output.push(ch);
}

type DeclarationOrder = (usize, usize);

#[derive(Default)]
struct HostOptions<'a> {
    declaration: Option<(DeclarationOrder, &'a Path)>,
    values: HashMap<Setting, &'a str>,
    identities: Vec<&'a str>,
    identity_none: bool,
    skipped_dynamic_match: bool,
    proxy: Option<(Proxy, &'a str)>,
}

impl HostOptions<'_> {
    fn hostname<'a>(
        &'a self,
        alias: &'a str,
        unsupported: impl FnMut(char),
    ) -> Result<Cow<'a, str>, String> {
        match self.values.get(&Setting::HostName) {
            Some(value) => {
                expand_tokens(value, |token| (token == 'h').then_some(alias), unsupported)
            }
            None => Ok(Cow::Borrowed(alias)),
        }
    }

    fn candidate(
        &self,
        alias: &str,
        source: &Path,
        home: &Path,
        local_user: Option<&str>,
        existing: &[SshServer],
        bytes_left: &mut usize,
    ) -> Option<SshConfigHostCandidate> {
        let mut warnings = Warnings::default();
        if self.skipped_dynamic_match {
            warnings.push(
                "配置中包含无法静态评估的动态 Match 块，该主机连接或认证参数可能与实际 ssh 不同，请核对后再导入"
                    .into(),
            );
        }
        let host = match self.hostname(alias, |token| {
            warnings.push(format!("HostName 包含不支持的令牌 %{token}"));
        }) {
            Ok(host) => host,
            Err(error) => {
                warnings.push(format!("HostName {error}，已使用别名"));
                Cow::Borrowed(alias)
            }
        };
        let port = self
            .values
            .get(&Setting::Port)
            .map_or(22, |value| match value.parse::<u16>() {
                Ok(port) if port != 0 => u64::from(port),
                _ => {
                    warnings.push(format!("Port {value} 无效，已使用默认端口 22"));
                    22
                }
            });
        let user = self.values.get(&Setting::User).copied();
        let username = user.or(local_user).unwrap_or("root");
        if user.is_none() && local_user.is_none() {
            warnings.push("未配置 User，且无法获取本地用户名，已使用 root".into());
        }
        let disabled = |setting| {
            self.values
                .get(&setting)
                .is_some_and(|value| value.eq_ignore_ascii_case("no"))
        };
        let auth_method = match (
            disabled(Setting::PubkeyAuth),
            disabled(Setting::PasswordAuth),
        ) {
            (true, true) => {
                warnings.push(
                    "SSH 配置同时禁用了公钥认证与密码认证，内置客户端可能无法完成认证，请确认认证方式"
                        .into(),
                );
                AuthMethod::Key
            }
            (true, false) => {
                warnings.push("SSH 配置禁用了公钥认证，已选择密码认证，请填写 SSH 密码".into());
                AuthMethod::Password
            }
            (false, _) => AuthMethod::Key,
        };

        let home_text = home.to_string_lossy();
        let port_text = port.to_string();
        let mut identity_files = Vec::new();
        let mut raw_seen = HashSet::new();
        let mut expanded_seen = HashSet::new();
        for &value in &self.identities {
            if !raw_seen.insert(value) {
                continue;
            }
            if raw_seen.len() > MAX_IDENTITIES_PER_HOST {
                warnings.partial(format!(
                    "IdentityFile 超过每个主机的上限 {MAX_IDENTITIES_PER_HOST}，仅显示部分结果"
                ));
                break;
            }
            let path = expand_tokens(
                value,
                |token| match token {
                    'd' => Some(home_text.as_ref()),
                    'h' => Some(host.as_ref()),
                    'n' => Some(alias),
                    'p' => Some(port_text.as_str()),
                    'r' => Some(username),
                    'u' => local_user,
                    _ => None,
                },
                |token| warnings.push(format!("IdentityFile 包含不支持的令牌 %{token}")),
            );
            match path.and_then(|path| expand_env(&path, home).map(Cow::into_owned)) {
                Ok(path) => {
                    if !consume_budget(bytes_left, path.len()) {
                        return None;
                    }
                    if expanded_seen.insert(path.clone()) {
                        identity_files.push(path);
                    }
                }
                Err(error) => warnings.push(format!("IdentityFile {error}")),
            }
        }
        let private_key_path = choose_private_key(&identity_files, home, &mut warnings);
        if self.identity_none && self.identities.is_empty() {
            warnings.push(
                "配置了 IdentityFile none（禁用默认私钥），内置客户端留空私钥时仍会尝试默认私钥，导入前请确认认证方式"
                    .into(),
            );
        }

        let mut proxy_jump = None;
        let mut proxy_command = None;
        if let Some((kind, value)) = self
            .proxy
            .filter(|(_, value)| !value.eq_ignore_ascii_case("none"))
        {
            match kind {
                Proxy::Jump => {
                    proxy_jump = Some(value.to_owned());
                    warnings.push(format!(
                        "配置了 ProxyJump ({value})，内置 SSH 客户端暂不支持跳板机直连"
                    ));
                }
                Proxy::Command => {
                    proxy_command = Some(value.to_owned());
                    warnings.push("内置 SSH 客户端无法直接使用 ProxyCommand".into());
                }
            }
        }

        let candidate = SshConfigHostCandidate {
            alias: alias.to_owned(),
            existing_server_id_by_name: existing
                .iter()
                .find(|server| server.name.trim() == alias)
                .map(|server| server.id.clone()),
            existing_server_name_by_endpoint: existing
                .iter()
                .find(|server| {
                    server.host.trim().eq_ignore_ascii_case(&host)
                        && server.port == port
                        && server.username.trim() == username
                })
                .map(|server| server.name.clone()),
            source_file: source.to_string_lossy().into_owned(),
            host: host.into_owned(),
            port,
            username: username.to_owned(),
            username_inferred: user.is_none(),
            auth_method,
            private_key_path,
            identity_files,
            proxy_jump,
            proxy_command,
            warnings: warnings.finish(),
        };
        let size = [
            Some(candidate.alias.as_str()),
            Some(candidate.host.as_str()),
            Some(candidate.username.as_str()),
            Some(candidate.source_file.as_str()),
            candidate.private_key_path.as_deref(),
            candidate.proxy_jump.as_deref(),
            candidate.proxy_command.as_deref(),
            candidate.existing_server_id_by_name.as_deref(),
            candidate.existing_server_name_by_endpoint.as_deref(),
        ]
        .into_iter()
        .flatten()
        .chain(candidate.warnings.iter().map(String::as_str))
        .map(str::len)
        .sum();
        consume_budget(bytes_left, size).then_some(candidate)
    }
}

fn expand_tokens<'a, 'b>(
    value: &'a str,
    replacement: impl Fn(char) -> Option<&'b str>,
    mut unsupported: impl FnMut(char),
) -> Result<Cow<'a, str>, String> {
    if !value.contains('%') {
        return Ok(Cow::Borrowed(value));
    }
    let mut output = String::new();
    let mut chars = value.chars();
    while let Some(ch) = chars.next() {
        if ch != '%' {
            push_expanded(&mut output, ch.encode_utf8(&mut [0; 4]))?;
        } else {
            match chars.next() {
                Some('%') => push_expanded(&mut output, "%")?,
                Some(token) => match replacement(token) {
                    Some(text) => push_expanded(&mut output, text)?,
                    None => {
                        unsupported(token);
                        push_expanded(&mut output, "%")?;
                        push_expanded(&mut output, token.encode_utf8(&mut [0; 4]))?;
                    }
                },
                None => return Err("包含无效的末尾 % 占位符".into()),
            }
        }
    }
    Ok(Cow::Owned(output))
}

fn choose_private_key(
    identities: &[String],
    home: &Path,
    warnings: &mut Warnings,
) -> Option<String> {
    fn without_public_suffix(path: &str) -> Option<&str> {
        let suffix = path.len().checked_sub(".pub".len())?;
        path.get(suffix..)?
            .eq_ignore_ascii_case(".pub")
            .then_some(&path[..suffix])
    }

    let mut private_key = None;
    let mut missing_private = None;
    let mut public_only = false;
    for path in identities {
        let public = without_public_suffix(path);
        let private = public.unwrap_or(path);
        if without_public_suffix(private).is_none() && expand_home(private, home).is_file() {
            private_key.get_or_insert(private);
        } else if public.is_some() {
            public_only = true;
            warnings.push(format!(
                "IdentityFile {path} 指向公钥，本机找不到对应的私钥文件"
            ));
        } else {
            missing_private.get_or_insert(private);
        }
    }
    if let Some(path) = private_key {
        return Some(path.to_owned());
    }
    if public_only {
        return None;
    }
    let path = missing_private?;
    warnings.push(format!("本机找不到 SSH 私钥文件 {path}"));
    Some(path.to_owned())
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::{
        coordinator::defaults,
        db::{Db, Table::Servers},
    };
    use serde_json::json;
    use tempfile::TempDir;

    struct Fixture {
        home: TempDir,
        config: PathBuf,
    }

    impl Fixture {
        fn new() -> Result<Self> {
            let home = TempDir::new()?;
            let config = home.path().join(".ssh").join("config");
            Ok(Self { home, config })
        }

        fn write(&self, path: &str, contents: impl AsRef<[u8]>) -> Result<PathBuf> {
            let path = path
                .split('/')
                .fold(self.home.path().to_path_buf(), |acc, part| acc.join(part));
            fs::create_dir_all(path.parent().unwrap())?;
            fs::write(&path, contents)?;
            Ok(path)
        }

        fn discover(&self, user: Option<&str>) -> Result<SshConfigDiscoveryResult> {
            discover_from_path(&self.config, self.home.path(), user, &[])
        }
    }

    #[test]
    fn parses_quoted_arguments_crlf_and_first_seen_aliases() -> Result<()> {
        let fixture = Fixture::new()?;
        fixture.write(".ssh/my key", "")?;
        fixture.write(
            ".ssh/config",
            concat!(
                "   # User ignored\r\n",
                "  UsEr=work\r\n",
                "hOsT alpha \"office lab\" alpha # comment\r\n",
                "  HostName = office.example\r\n",
                "  Port=2222\r\n",
                "  IdentityFile \"~\\.ssh/my key\"\r\n",
                "Host beta alpha\r\n",
                "  HostName beta.example\r\n",
            ),
        )?;

        let result = fixture.discover(Some("local"))?;
        assert!(result.exists);
        assert_eq!(result.config_path, fixture.config.to_string_lossy());
        assert!(result.warnings.is_empty());
        let hosts = result.hosts;
        assert_eq!(
            hosts
                .iter()
                .map(|host| host.alias.as_str())
                .collect::<Vec<_>>(),
            ["alpha", "office lab", "beta",]
        );
        for host in &hosts[..2] {
            assert_eq!(host.host, "office.example");
            assert_eq!(host.port, 2222);
            assert_eq!(host.username, "work");
            assert!(!host.username_inferred);
            assert_eq!(host.source_file, result.config_path);
            assert_eq!(host.private_key_path.as_deref(), Some(r"~\.ssh/my key"));
            assert!(host.warnings.is_empty());
        }
        assert_eq!(hosts[2].host, "beta.example");
        assert_eq!(hosts[2].port, 22);
        assert!(hosts[2].private_key_path.is_none());
        Ok(())
    }

    #[test]
    fn evaluates_positive_negated_and_wildcard_patterns_in_order() -> Result<()> {
        let fixture = Fixture::new()?;
        fixture.write(
            ".ssh/config",
            "Host *\nUser default\n\
             Host prod-?* !prod-db\nHostName %h.production\nPort 2222\n\
             Host prod-app prod-db prod- test\nUser ignored\n\
             Host *\nHostName %h.fallback\nPort 9999\n",
        )?;

        let result = fixture.discover(Some("local"))?;
        let hosts = result.hosts;
        assert_eq!(hosts[0].host, "prod-app.production");
        assert_eq!(hosts[0].port, 2222);
        assert_eq!(hosts[1].host, "prod-db.fallback");
        assert_eq!(hosts[1].port, 9999);
        assert_eq!(hosts[2].host, "prod-.fallback");
        assert_eq!(hosts[3].host, "test.fallback");
        assert!(hosts.iter().all(|host| host.username == "default"));
        Ok(())
    }

    #[test]
    fn match_sections_use_the_target_hostname_and_do_not_leak() -> Result<()> {
        let fixture = Fixture::new()?;
        fixture.write(
            ".ssh/config",
            r#"Host app admin other
Host app
    HostName app.example
Match host admin,*.example,!admin
    Port 2200
Match exec "echo never executed"
    User unsupported
    HostName ignored
Match all
    User fallback
Host *
    Port 2222
"#,
        )?;
        let result = fixture.discover(Some("local"))?;
        let hosts = result.hosts;
        assert_eq!(
            (hosts[0].host.as_str(), hosts[0].port),
            ("app.example", 2200)
        );
        assert_eq!((hosts[1].host.as_str(), hosts[1].port), ("admin", 2222));
        assert_eq!((hosts[2].host.as_str(), hosts[2].port), ("other", 2222));
        assert!(hosts.iter().all(|host| host.username == "fallback"));
        assert_eq!(result.warnings.len(), 1);
        assert!(result.warnings[0].contains("动态或不支持的 Match"));
        Ok(())
    }

    #[test]
    fn dynamic_match_warns_for_authentication_only_directives() -> Result<()> {
        let fixture = Fixture::new()?;
        for directive in ["PubkeyAuthentication no", "PasswordAuthentication yes"] {
            fixture.write(
                ".ssh/config",
                format!("Host app\nMatch exec \"echo never executed\"\n    {directive}\n"),
            )?;
            let result = fixture.discover(Some("local"))?;
            assert_eq!(result.warnings.len(), 1, "{directive}");
            assert!(result.warnings[0].contains("动态或不支持的 Match"));
            let [app] = result.hosts.as_slice() else {
                panic!("expected one discovered host");
            };
            assert_eq!(app.warnings.len(), 1, "{directive}");
            assert!(app.warnings[0].contains("无法静态评估的动态 Match"));
            assert_eq!(app.auth_method, AuthMethod::Key);
        }
        Ok(())
    }

    #[test]
    fn dynamic_match_warning_respects_static_clauses_and_is_deduplicated() -> Result<()> {
        let fixture = Fixture::new()?;
        fixture.write(
            ".ssh/config",
            r#"Host app other-only
Match host other-only exec "echo never executed"
    PubkeyAuthentication no
Match exec "echo host app" originalhost other-only
    PasswordAuthentication yes
"#,
        )?;
        let result = fixture.discover(Some("local"))?;
        let [app, other] = result.hosts.as_slice() else {
            panic!("expected two discovered hosts");
        };
        assert_eq!(app.alias, "app");
        assert!(app.warnings.is_empty());
        assert_eq!(other.alias, "other-only");
        assert_eq!(other.warnings.len(), 1);
        assert!(other.warnings[0].contains("无法静态评估的动态 Match"));
        assert_eq!(result.warnings.len(), 1);
        Ok(())
    }

    #[test]
    fn matches_static_clauses_against_the_current_host_and_user() -> Result<()> {
        let fixture = Fixture::new()?;
        fixture.write(
            ".ssh/config",
            r#"Host app db no-user
Host app
    HostName APP.Example
    User deploy
Host db
    HostName db.internal
    User deploy
Host no-user
    HostName other.example
Match host=*.EXAMPLE user deploy
    Port 2200
Match !host *.internal !user=Deploy localuser=alice
    IdentityFile "~/.ssh/local-match"
Match originalhost=APP !localuser=bob
    ProxyJump gateway
Match all final
    ProxyCommand ignored
Match all user deploy
    Include unsupported.conf
Match originalhost=no-user user alice
    Port 2201
Match all
    Port 2202
"#,
        )?;
        fixture.write(".ssh/unsupported.conf", "Host hidden\n")?;
        let result = fixture.discover(Some("alice"))?;
        let [app, db, no_user] = result.hosts.as_slice() else {
            panic!("expected three discovered hosts");
        };
        assert_eq!((app.host.as_str(), app.port), ("APP.Example", 2200));
        assert_eq!(app.identity_files, ["~/.ssh/local-match"]);
        assert_eq!(app.proxy_jump.as_deref(), Some("gateway"));
        assert_eq!(db.port, 2202);
        assert!(db.identity_files.is_empty());
        assert!(db.proxy_jump.is_none());
        assert_eq!(no_user.port, 2201);
        assert_eq!(no_user.identity_files, ["~/.ssh/local-match"]);
        assert_eq!(result.warnings.len(), 1);
        assert!(result.warnings[0].contains("动态或不支持的 Match"));
        Ok(())
    }

    #[test]
    fn parses_escapes_and_expands_environment_variables_in_paths() -> Result<()> {
        assert_eq!(
            arguments(r#"'some path' "a\"b" "C:\\Users\\a\\id" some\ path ~\.ssh\id C:\Users\alice\.ssh\id C:\\Users\\alice\\.ssh\\id a\"b c\'d"#)
                .unwrap(),
            [
                "some path",
                "a\"b",
                r"C:\Users\a\id",
                "some path",
                r"~\.ssh\id",
                r"C:\Users\alice\.ssh\id",
                r"C:\Users\alice\.ssh\id",
                "a\"b",
                "c'd",
            ]
        );
        let (_, value) = split_directive("IdentityFile path\\ ").unwrap();
        assert_eq!(arguments(value).unwrap(), ["path "]);
        let fixture = Fixture::new()?;
        let private = fixture.write(".ssh/a key", "")?;
        fixture.write(".ssh/more config", "Host env\n")?;
        fixture.write(
            ".ssh/config",
            r#"Include '${HOME}/.ssh/more config' ${MARISA_TEST_MISSING_SSH_ENV_6CE4}/config
Host *
    IdentityFile ${HOME}/.ssh/a\ key
    IdentityFile ${MARISA_TEST_MISSING_SSH_ENV_6CE4}/key
"#,
        )?;
        let result = fixture.discover(Some("local"))?;
        let host = &result.hosts[0];
        assert_eq!(host.alias, "env");
        assert_eq!(
            host.private_key_path.as_deref(),
            Some(format!("{}/.ssh/a key", fixture.home.path().display()).as_str())
        );
        assert_eq!(
            host.private_key_path.as_deref().map(Path::new),
            Some(private.as_path())
        );
        assert!(host
            .warnings
            .iter()
            .any(|warning| warning.contains("IdentityFile 无法解析环境变量")));
        assert!(result
            .warnings
            .iter()
            .any(|warning| warning.contains("Include 无法解析环境变量")));
        if let Ok(path) = env::var("PATH") {
            assert_eq!(expand_env("${PATH}", fixture.home.path()).unwrap(), path);
        }
        Ok(())
    }

    #[test]
    fn expands_includes_in_order_and_keeps_the_enclosing_scope() -> Result<()> {
        let fixture = Fixture::new()?;
        fixture.write(
            ".ssh/config",
            r#"Include config.d/*.conf "~\shared config" missing missing/*.conf
Host gated*
    Include tree/[ab]?/file?.inc
    Port 2203
Match host match
    Include match.inc
Host gated gated-child match other
Host *
    User fallback
"#,
        )?;
        fixture.write("shared config", "Host from-home\n")?;
        fixture.write(".ssh/config.d/20.conf", "Host early late\nPort 9999\n")?;
        let first = fixture.write(
            ".ssh/config.d/10.conf",
            "Host early\nPort 2200\nInclude config\n",
        )?;
        fixture.write(".ssh/tree/b1/file1.inc", "Host gated-child\nUser second\n")?;
        let child = fixture.write(
            ".ssh/tree/a1/file2.inc",
            "Host gated-child hidden\nUser child\n",
        )?;
        fixture.write(".ssh/tree/c1/file3.inc", "Host gated-outside\n")?;
        fixture.write(".ssh/match.inc", "User match-user\nHost hidden-match\n")?;

        let result = fixture.discover(Some("local"))?;
        let hosts = result.hosts;
        assert_eq!(
            hosts
                .iter()
                .map(|host| host.alias.as_str())
                .collect::<Vec<_>>(),
            [
                "early",
                "late",
                "from-home",
                "gated-child",
                "gated",
                "match",
                "other",
            ]
        );
        assert_eq!(Path::new(&hosts[0].source_file), first.as_path());
        assert_eq!(hosts[0].port, 2200);
        assert_eq!(hosts[1].port, 9999);
        assert_eq!(Path::new(&hosts[3].source_file), child.as_path());
        assert_eq!((hosts[3].username.as_str(), hosts[3].port), ("child", 2203));
        assert_eq!(
            (hosts[4].username.as_str(), hosts[4].port),
            ("fallback", 2203)
        );
        assert_eq!(hosts[5].username, "match-user");
        assert_eq!(
            (hosts[6].username.as_str(), hosts[6].port),
            ("fallback", 22)
        );
        assert_eq!(result.warnings.len(), 1);
        assert!(result.warnings[0].contains("循环 Include"));
        assert_eq!(expand_home("~", fixture.home.path()), fixture.home.path());
        Ok(())
    }

    #[test]
    fn limits_include_depth_count_and_file_size_and_recovers_from_invalid_files() -> Result<()> {
        let fixture = Fixture::new()?;
        fixture.write(
            ".ssh/config",
            "Include invalid big folder depth/01 files/*\nHost root\n",
        )?;
        fixture.write(".ssh/invalid", [0xff])?;
        let big = fixture.write(".ssh/big", "")?;
        fs::OpenOptions::new()
            .write(true)
            .open(big)?
            .set_len(MAX_FILE_BYTES + 1)?;
        fs::create_dir(fixture.home.path().join(".ssh/folder"))?;
        for depth in 1..=MAX_INCLUDE_DEPTH + 1 {
            fixture.write(
                &format!(".ssh/depth/{depth:02}"),
                format!("Include depth/{:02}\nHost depth-{depth}\n", depth + 1),
            )?;
        }
        for index in 0..MAX_FILES {
            fixture.write(
                &format!(".ssh/files/{index:02}"),
                format!("Host file-{index}\n"),
            )?;
        }

        let result = fixture.discover(Some("local"))?;
        assert_eq!(result.hosts.len(), MAX_FILES - 3);
        assert_eq!(result.hosts.first().unwrap().alias, "depth-16");
        assert_eq!(result.hosts.last().unwrap().alias, "root");
        assert_eq!(result.warnings.len(), 5);
        for expected in ["UTF-8", "2 MiB", "普通文件", "嵌套深度", "最大文件数"] {
            assert!(result
                .warnings
                .iter()
                .any(|warning| warning.contains(expected)));
        }
        Ok(())
    }

    #[test]
    fn expands_tokens_and_selects_the_first_existing_private_key() -> Result<()> {
        let fixture = Fixture::new()?;
        let private = fixture.write(".ssh/real key", "")?;
        fixture.write(".ssh/real key.pub", "")?;
        fixture.write(".ssh/after", "")?;
        fixture.write(".ssh/public-only.pub", "")?;
        fixture.write(
            ".ssh/config",
            r#"Host target
    HostName %h-%%.example
    User remote
    Port 2204
    IdentityFile "%d/%h/%n/%p/%r/%u/%%"
    IdentityFile "%d/.ssh/real key.pub"
    IdentityFile "%d/.ssh/real key.pub"
    IdentityFile "~/.ssh/after"
Host public-only
    IdentityFile "~/.ssh/also-missing"
    IdentityFile "~/.ssh/public-only.pub"
Host missing-key
    IdentityFile "~/.ssh/missing"
Host unsupported-tokens
    HostName %n.example
    IdentityFile "~/.ssh/%x"
"#,
        )?;
        let result = fixture.discover(Some("local"))?;
        let hosts = result.hosts;
        assert_eq!(hosts[0].host, "target-%.example");
        let expected_private = format!("{}/.ssh/real key", fixture.home.path().display());
        assert_eq!(
            hosts[0].identity_files,
            [
                format!(
                    "{}/target-%.example/target/2204/remote/local/%",
                    fixture.home.path().display()
                ),
                format!("{expected_private}.pub"),
                "~/.ssh/after".into(),
            ]
        );
        assert_eq!(
            hosts[0].private_key_path.as_deref(),
            Some(expected_private.as_str())
        );
        assert_eq!(
            hosts[0].private_key_path.as_deref().map(Path::new),
            Some(private.as_path())
        );
        assert!(hosts[0].warnings.is_empty());
        assert!(hosts[1].private_key_path.is_none());
        assert_eq!(
            hosts[1].identity_files,
            ["~/.ssh/also-missing", "~/.ssh/public-only.pub"]
        );
        assert!(hosts[1]
            .warnings
            .iter()
            .any(|warning| warning.contains("公钥")));
        assert_eq!(hosts[2].private_key_path.as_deref(), Some("~/.ssh/missing"));
        assert!(hosts[2]
            .warnings
            .iter()
            .any(|warning| warning.contains("找不到 SSH 私钥")));
        assert_eq!(hosts[3].host, "%n.example");
        assert!(hosts[3].identity_files[0].ends_with("/%x"));
        for token in [
            "HostName 包含不支持的令牌 %n",
            "IdentityFile 包含不支持的令牌 %x",
        ] {
            assert!(hosts[3]
                .warnings
                .iter()
                .any(|warning| warning.contains(token)));
        }
        Ok(())
    }

    #[test]
    fn identity_none_warns_about_default_keys_and_preserves_explicit_files() -> Result<()> {
        let fixture = Fixture::new()?;
        fixture.write(".ssh/id_custom", "")?;
        fixture.write(
            ".ssh/config",
            "Host disabled none-before none-after\n\
             Host disabled none-before\n    IdentityFile NoNe\n\
             Host none-before none-after\n    IdentityFile ~/.ssh/id_custom\n\
             Host none-after\n    IdentityFile none\n",
        )?;
        let result = fixture.discover(Some("local"))?;
        assert!(result.hosts[0].identity_files.is_empty());
        assert!(result.hosts[0].private_key_path.is_none());
        assert_eq!(result.hosts[0].warnings.len(), 1);
        assert!(result.hosts[0].warnings[0].contains("IdentityFile none（禁用默认私钥）"));
        for host in &result.hosts[1..] {
            assert_eq!(host.identity_files, ["~/.ssh/id_custom"]);
            assert_eq!(host.private_key_path.as_deref(), Some("~/.ssh/id_custom"));
            assert!(host.warnings.is_empty());
        }
        Ok(())
    }

    #[test]
    fn bare_trailing_percent_warns_for_hostname_and_identity_file() -> Result<()> {
        let fixture = Fixture::new()?;
        fixture.write(
            ".ssh/config",
            "Host app\n    HostName remote.test%\n    IdentityFile ~/.ssh/key%\n",
        )?;
        let result = fixture.discover(Some("local"))?;
        let host = &result.hosts[0];
        assert_eq!(host.host, "app");
        assert!(host.private_key_path.is_none());
        assert_eq!(host.warnings.len(), 2);
        assert!(host.warnings[0].contains("HostName 包含无效的末尾 % 占位符"));
        assert!(host.warnings[1].contains("IdentityFile 包含无效的末尾 % 占位符"));
        Ok(())
    }

    #[test]
    fn adversarial_config_returns_bounded_partial_results_in_order() -> Result<()> {
        let fixture = Fixture::new()?;
        let mut config = String::new();
        for index in 0..MAX_WARNINGS + 2 {
            config.push_str(&format!(
                "Include ${{MARISA_TEST_MISSING_ENV_6CE4_{index}}}\n"
            ));
        }
        for index in 0..MAX_SECTIONS + 50 {
            config.push_str(&format!("Host h{index}\nPort 2200\n"));
        }
        fixture.write(".ssh/config", config)?;
        let result = fixture.discover(Some("local"))?;
        assert!(!result.hosts.is_empty());
        assert!(result.hosts.len() < MAX_ALIASES);
        for (index, host) in result.hosts.iter().enumerate() {
            assert_eq!(host.alias, format!("h{index}"));
            assert_eq!(host.port, 2200);
        }
        assert_eq!(result.warnings.len(), MAX_WARNINGS);
        for expected in [
            "部分结果",
            "最大 Host 别名数",
            "最大段数",
            "最大求值步数",
            "已省略其余警告",
        ] {
            assert!(result
                .warnings
                .iter()
                .any(|warning| warning.contains(expected)));
        }
        Ok(())
    }

    #[test]
    fn glob_budget_counts_unmatched_directory_entries() -> Result<()> {
        let fixture = Fixture::new()?;
        fixture.write(".ssh/config", "")?;
        fixture.write(".ssh/budget/one", "")?;
        fixture.write(".ssh/budget/two", "")?;
        let mut warnings = Warnings::default();
        let mut entries_left = 2;
        let paths = expand_glob(
            &fixture.home.path().join(".ssh/budget/absent-*"),
            &mut entries_left,
            &mut warnings,
        );
        assert!(paths.is_empty());
        assert_eq!(entries_left, 0);
        assert!(warnings.finish()[0].contains("仅显示部分结果"));
        Ok(())
    }

    #[test]
    fn glob_budget_counts_probes_of_empty_and_missing_directories() -> Result<()> {
        let fixture = Fixture::new()?;
        fs::create_dir_all(fixture.home.path().join(".ssh/empty"))?;
        let mut warnings = Warnings::default();
        let mut entries_left = 2;
        for (directory, remaining) in [("empty", 1), ("missing", 0)] {
            let pattern = fixture.home.path().join(".ssh").join(directory).join("*");
            assert!(expand_glob(&pattern, &mut entries_left, &mut warnings).is_empty());
            assert_eq!(entries_left, remaining);
        }
        assert!(warnings.partial.is_empty());
        let pattern = fixture.home.path().join(".ssh/empty/*");
        assert!(expand_glob(&pattern, &mut entries_left, &mut warnings).is_empty());
        assert!(warnings.finish()[0].contains("仅显示部分结果"));
        Ok(())
    }

    #[test]
    fn identity_budget_deduplicates_raw_paths_caps_expansion_and_charges_result_bytes() -> Result<()>
    {
        let fixture = Fixture::new()?;
        let alias = "host-with-expanded-name";
        let identity = "%n/key-0";
        let distinct: Vec<_> = (1..=MAX_IDENTITIES_PER_HOST)
            .map(|index| format!("%n/key-{index}"))
            .collect();
        let options = HostOptions {
            identities: std::iter::repeat_n(identity, MAX_IDENTITIES_PER_HOST * 4)
                .chain(distinct.iter().map(String::as_str))
                .collect(),
            ..Default::default()
        };
        let mut bytes_left = MAX_RESULT_BYTES;
        let candidate = |bytes_left: &mut usize| {
            options.candidate(
                alias,
                &fixture.config,
                fixture.home.path(),
                Some("local"),
                &[],
                bytes_left,
            )
        };
        let host = candidate(&mut bytes_left).expect("expected capped candidate");
        let expected: Vec<_> = (0..MAX_IDENTITIES_PER_HOST)
            .map(|index| format!("{alias}/key-{index}"))
            .collect();
        assert_eq!(host.identity_files, expected);
        assert!(host.warnings.iter().any(|warning| {
            warning.contains("IdentityFile") && warning.contains("仅显示部分结果")
        }));
        let result_bytes = [
            host.alias.as_str(),
            host.host.as_str(),
            host.username.as_str(),
            host.source_file.as_str(),
            host.private_key_path.as_deref().unwrap(),
        ]
        .into_iter()
        .chain(host.identity_files.iter().map(String::as_str))
        .chain(host.warnings.iter().map(String::as_str))
        .map(str::len)
        .sum::<usize>();
        assert_eq!(MAX_RESULT_BYTES - bytes_left, result_bytes);
        assert!(candidate(&mut (result_bytes - 1)).is_none());
        Ok(())
    }

    #[test]
    fn caps_amplification_from_percent_and_environment_expansion() -> Result<()> {
        let replacement = "a".repeat(MAX_VALUE_BYTES);
        assert!(expand_tokens("%h%h", |_| Some(&replacement), |_| {}).is_err());
        let home = Path::new(&replacement);
        assert!(expand_env(" ${HOME}", home).is_err());

        let fixture = Fixture::new()?;
        let alias = "a".repeat(MAX_VALUE_BYTES / 2);
        fixture.write(
            ".ssh/config",
            format!("Host {alias}\nHostName %h%h%h\nIdentityFile %h%h%h\n"),
        )?;
        let result = fixture.discover(Some("local"))?;
        assert_eq!(result.hosts[0].host, alias);
        assert!(result.hosts[0].identity_files.is_empty());
        assert_eq!(result.hosts[0].warnings.len(), 2);
        Ok(())
    }

    #[test]
    fn reports_effective_proxies_and_password_auth_and_respects_none() -> Result<()> {
        let fixture = Fixture::new()?;
        fixture.write(
            ".ssh/config",
            r#"Host jump
    ProxyJump gateway:2222
    PubkeyAuthentication NO
    PasswordAuthentication yes
    Port 65536
Host command
    ProxyCommand = nc -X connect -x "proxy host:8080" %h %p
Host direct
    ProxyJump NoNe
    ProxyCommand ignored
Host direct2
    ProxyCommand none
Host no-password
    PubkeyAuthentication no
    PasswordAuthentication No
Host *
    ProxyJump fallback
    Port 2200
"#,
        )?;
        let result = fixture.discover(Some(""))?;
        let hosts = result.hosts;
        assert_eq!(hosts[0].proxy_jump.as_deref(), Some("gateway:2222"));
        assert_eq!(hosts[0].auth_method, AuthMethod::Password);
        assert_eq!(hosts[0].port, 22);
        assert!(hosts[0].username_inferred);
        assert_eq!(hosts[0].username, "root");
        for expected in ["ProxyJump (gateway:2222)", "密码认证", "65536", "root"] {
            assert!(hosts[0]
                .warnings
                .iter()
                .any(|warning| warning.contains(expected)));
        }
        assert_eq!(
            hosts[1].proxy_command.as_deref(),
            Some(r#"nc -X connect -x "proxy host:8080" %h %p"#)
        );
        assert!(hosts[1].proxy_jump.is_none());
        assert!(hosts[1]
            .warnings
            .iter()
            .any(|warning| warning.contains("ProxyCommand")));
        for host in &hosts[2..4] {
            assert!(host.proxy_jump.is_none() && host.proxy_command.is_none());
            assert!(host
                .warnings
                .iter()
                .all(|warning| !warning.contains("Proxy")));
        }
        assert_eq!(hosts[4].auth_method, AuthMethod::Key);
        assert!(hosts[4]
            .warnings
            .iter()
            .any(|warning| warning.contains("同时禁用了公钥认证与密码认证")));
        Ok(())
    }

    #[test]
    fn returns_empty_discovery_for_a_missing_config_and_matches_existing_servers() -> Result<()> {
        let fixture = Fixture::new()?;
        let result = fixture.discover(None)?;
        assert!(!result.exists);
        assert!(result.hosts.is_empty() && result.warnings.is_empty());

        fixture.write(
            ".ssh/config",
            "Host by-name endpoint\nHostName remote.test\nPort 2200\n",
        )?;
        let db = Db::open(&fixture.home.path().join("marisa.db"))?;
        db.server(
            "name",
            false,
            &json!({
                "name": " by-name ", "host": "other.test", "username": "local", "authMethod": "key",
            }),
            false,
            &defaults(),
        )?;
        db.server("endpoint", false, &json!({
            "name": "newer", "host": " REMOTE.TEST ", "port": 2200, "username": " local ", "authMethod": "key",
        }), false, &defaults())?;
        let servers: Vec<SshServer> = serde_json::from_value(json!(db.list(Servers, None)?))?;
        let result = discover_from_path(
            &fixture.config,
            fixture.home.path(),
            Some("local"),
            &servers,
        )?;
        let hosts = result.hosts;
        assert!(hosts[0].username_inferred);
        assert_eq!(hosts[0].existing_server_id_by_name.as_deref(), Some("name"));
        assert_eq!(
            hosts[0].existing_server_name_by_endpoint.as_deref(),
            Some("newer")
        );
        assert!(hosts[1].existing_server_id_by_name.is_none());
        assert_eq!(
            hosts[1].existing_server_name_by_endpoint.as_deref(),
            Some("newer")
        );
        Ok(())
    }

    #[test]
    fn match_final_warns_even_when_hostname_is_set_later() -> Result<()> {
        let fixture = Fixture::new()?;
        fixture.write(
            ".ssh/config",
            r#"Match final host remote.test
    PubkeyAuthentication no
Host app
    HostName remote.test
"#,
        )?;
        let result = fixture.discover(Some("local"))?;
        assert_eq!(result.hosts.len(), 1);
        assert!(result.hosts[0]
            .warnings
            .iter()
            .any(|warning| warning.contains("动态 Match 块")));
        assert!(result
            .warnings
            .iter()
            .any(|warning| warning.contains("Match 块")));
        Ok(())
    }
}
