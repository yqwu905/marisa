//! Search only the visible text in an append-only history. Keep neither tool
//! payloads nor images in memory between queries, and never parse a history
//! while holding the global append lock.
use super::{content, SessionStore};
use anyhow::Result;
use serde_json::Value;
use std::{
    collections::HashMap,
    fs::File,
    io::{BufRead, BufReader, ErrorKind, Read},
    sync::Arc,
    time::SystemTime,
};

const MAX_BYTES: usize = 16 * 1024 * 1024;
const MAX_SESSIONS: usize = 2048;
type Messages = Vec<(String, String)>;

struct Snapshot {
    stamp: (u64, SystemTime),
    text: Arc<Messages>,
    size: usize,
}

#[derive(Default)]
pub(super) struct SearchCache {
    snapshots: HashMap<String, Snapshot>,
    size: usize,
}

impl SearchCache {
    pub(super) fn forget(&mut self, id: &str) {
        if let Some(old) = self.snapshots.remove(id) {
            self.size -= old.size;
        }
    }
}

impl SessionStore {
    pub(crate) fn find_message(
        &self,
        id: &str,
        matches: impl Fn(&str) -> Option<String>,
    ) -> Result<Option<(String, String)>> {
        let path = self.path(id)?;
        let (file, stamp) = {
            let _guard = self.line_counts.lock();
            let file = match File::open(&path) {
                Ok(f) => f,
                Err(e) if e.kind() == ErrorKind::NotFound => return Ok(None),
                Err(e) => return Err(e.into()),
            };
            let metadata = file.metadata()?;
            (file, (metadata.len(), metadata.modified()?))
        };
        let cached = {
            let cache = self.search_cache.lock();
            cache
                .snapshots
                .get(id)
                .filter(|s| s.stamp == stamp)
                .map(|s| s.text.clone())
        };
        if let Some(rows) = cached {
            return Ok(rows
                .iter()
                .rev()
                .find_map(|(id, text)| matches(text).map(|s| (id.clone(), s))));
        }

        let mut input = BufReader::new(file.take(stamp.0));
        let mut rows = Vec::new();
        let mut size = 0;
        let mut found = None;
        let mut line = Vec::new();
        let mut index = 0;
        while input.read_until(b'\n', &mut line)? != 0 {
            let entry = serde_json::from_slice::<Value>(&line);
            line.clear();
            let n = index;
            index += 1;
            let Ok(entry) = entry else { continue };
            let message = &entry["message"];
            if entry["type"] != "message"
                || !matches!(
                    message["role"].as_str(),
                    Some("user" | "assistant" | "system")
                )
            {
                continue;
            }
            let text = content(&message["content"], "text");
            if text.is_empty() {
                continue;
            }
            let mid = entry["id"]
                .as_str()
                .map(str::to_owned)
                .unwrap_or_else(|| format!("line-{n}"));
            if let Some(snippet) = matches(&text) {
                found = Some((mid.clone(), snippet));
            }
            size += text.len() + mid.len() + std::mem::size_of::<(String, String)>();
            if size <= MAX_BYTES {
                rows.push((mid, text));
            }
        }
        // Callers scan most recently used sessions first. Keep those resident
        // when a search spans more text than the cache budget.
        // An append or removal may have raced the scan.
        let _guard = self.line_counts.lock();
        if !path
            .metadata()
            .is_ok_and(|m| m.len() == stamp.0 && m.modified().ok() == Some(stamp.1))
        {
            return Ok(found);
        }
        let mut cache = self.search_cache.lock();
        cache.forget(id);
        if cache.size + size <= MAX_BYTES && cache.snapshots.len() < MAX_SESSIONS {
            cache.snapshots.insert(
                id.to_owned(),
                Snapshot {
                    stamp,
                    text: Arc::new(rows),
                    size,
                },
            );
            cache.size += size;
        }
        Ok(found)
    }
}

#[test]
fn search_ignores_non_text_and_observes_append_and_delete() -> Result<()> {
    let dir = tempfile::tempdir()?;
    let store = SessionStore::new(dir.path())?;
    let append = |id: &str, text: &str| {
        store.append("test",&[
        serde_json::json!({"type":"message","id":id,"message":{"role":"user","content":[
            {"type":"text","text":text},{"type":"image","data":"excluded"},
            {"type":"thinking","thinking":"excluded"}
        ]}}).to_string(),
        serde_json::json!({"type":"message","message":{"role":"toolResult","content":"excluded"}}).to_string(),
    ])
    };
    let find = |q: &str| store.find_message("test", |s| s.contains(q).then(|| s.to_owned()));
    append("a", "短词")?;
    assert_eq!(find("词")?, Some(("a".into(), "短词".into())));
    assert_eq!(find("excluded")?, None);
    append("b", "新词")?;
    assert_eq!(find("词")?, Some(("b".into(), "新词".into())));
    store.remove("test")?;
    assert!(store.search_cache.lock().snapshots.is_empty());
    assert!(find("词")?.is_none());
    Ok(())
}
