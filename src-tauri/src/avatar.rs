//! The picture an account's Muse has on muse.ai, shown in the shell in
//! place of the account's initial.
//!
//! Account pages have no way to call the shell, so it evaluates
//! `avatar/page.js` and pulls the result. The page is untrusted: only a
//! PNG of exactly the size the script draws gets through. The last
//! picture is kept in one file per account outside `state.json`, so
//! sleeping accounts and restarts show it, and backups never carry it.

use base64::Engine;
use sha2::{Digest, Sha256};
use std::collections::HashMap;
use std::path::{Path, PathBuf};
use std::time::{Duration, Instant};

const PAGE_JS: &str = include_str!("avatar/page.js");

/// Side of the square the page script draws.
const SIDE: u32 = 96;
/// Base64 of a 96x96 RGBA PNG that did not compress at all is ~50 KB.
const MAX_DATA_URL: usize = 64 * 1024;
const PREFIX: &str = "data:image/png;base64,";

/// Waits before each attempt after a page load, while the page shows no
/// usable avatar yet. After these, and after a success, one look every
/// `REFRESH` is enough to notice a changed avatar.
const RETRIES: [Duration; 4] = [
    Duration::from_secs(6),
    Duration::from_secs(20),
    Duration::from_secs(60),
    Duration::from_secs(300),
];
const REFRESH: Duration = Duration::from_secs(30 * 60);

/// Answers `true` when a capture was started.
pub fn start_script(allow_loopback: bool) -> String {
    format!("({})({allow_loopback}, false)", function_source())
}

/// Collects the picture some time after [`start_script`].
pub fn read_script(allow_loopback: bool) -> String {
    format!("({})({allow_loopback}, true)", function_source())
}

fn function_source() -> &'static str {
    PAGE_JS.trim_end()
}

/// The PNG data URL in the `eval_with_callback` output of
/// [`read_script`], if it is one the shell may show. Platforms differ in
/// how often they JSON-encode the string, and some escape every slash.
pub fn parse(raw: &str) -> Option<String> {
    if raw.len() > MAX_DATA_URL * 2 {
        return None;
    }
    let mut text: String = serde_json::from_str(raw).ok()?;
    if text.starts_with('"') {
        text = serde_json::from_str(&text).ok()?;
    }
    is_valid(&text).then_some(text)
}

/// The declared size is checked too: a few KB of PNG can otherwise
/// unpack to gigabytes of pixels in the shell.
fn is_valid(url: &str) -> bool {
    if url.len() > MAX_DATA_URL {
        return false;
    }
    let Some(bytes) = url
        .strip_prefix(PREFIX)
        .and_then(|b64| base64::engine::general_purpose::STANDARD.decode(b64).ok())
    else {
        return false;
    };
    let side = SIDE.to_be_bytes();
    bytes.starts_with(b"\x89PNG\r\n\x1a\n\0\0\0\x0dIHDR")
        && bytes.get(16..20) == Some(&side)
        && bytes.get(20..24) == Some(&side)
}

/// Changes with the picture, so snapshots can say "there is a new one"
/// without carrying it.
fn revision(url: &str) -> String {
    Sha256::digest(url)[..8]
        .iter()
        .map(|b| format!("{b:02x}"))
        .collect()
}

/// Stored pictures plus when to look at each open page next.
pub struct Avatars {
    dir: PathBuf,
    revisions: HashMap<String, String>,
    /// When to look, and how many looks since the page load failed.
    due: HashMap<String, (Instant, usize)>,
    /// Bumped by every removal, so a picture already on its way from the
    /// old session cannot be stored after it.
    epoch: u64,
}

impl Avatars {
    pub fn load<'a>(data_dir: &Path, account_ids: impl Iterator<Item = &'a str>) -> Avatars {
        let mut avatars = Avatars {
            dir: data_dir.join("avatars"),
            revisions: HashMap::new(),
            due: HashMap::new(),
            epoch: 0,
        };
        for id in account_ids {
            if let Some(url) = avatars.get(id) {
                avatars.revisions.insert(id.to_string(), revision(&url));
            }
        }
        avatars
    }

    fn path(&self, account_id: &str) -> PathBuf {
        self.dir.join(format!(
            "{}.txt",
            crate::store::safe_id_component(account_id)
        ))
    }

    pub fn revision(&self, account_id: &str) -> Option<&str> {
        self.revisions.get(account_id).map(String::as_str)
    }

    /// Validated again: the file may have been changed on disk.
    pub fn get(&self, account_id: &str) -> Option<String> {
        use std::io::Read;
        let mut url = String::new();
        std::fs::File::open(self.path(account_id))
            .ok()?
            .take(MAX_DATA_URL as u64 + 1)
            .read_to_string(&mut url)
            .ok()?;
        is_valid(&url).then_some(url)
    }

    pub fn epoch(&self) -> u64 {
        self.epoch
    }

    /// Store a picture from [`parse`] that was requested at `epoch`.
    /// Returns whether the shell has something new to show.
    pub fn put(&mut self, account_id: &str, url: &str, epoch: u64) -> bool {
        let revision = revision(url);
        if epoch != self.epoch || self.revision(account_id) == Some(revision.as_str()) {
            return false;
        }
        let saved = std::fs::create_dir_all(&self.dir)
            .and_then(|()| crate::store::atomic_write(&self.path(account_id), url));
        // Without the file there is nothing to serve; the next look retries.
        if saved.is_err() {
            return false;
        }
        self.revisions.insert(account_id.to_string(), revision);
        true
    }

    pub fn forget(&mut self, account_id: &str) {
        self.epoch += 1;
        self.due.remove(account_id);
        self.revisions.remove(account_id);
        let _ = std::fs::remove_file(self.path(account_id));
    }

    pub fn clear(&mut self) {
        self.epoch += 1;
        self.due.clear();
        self.revisions.clear();
        let _ = std::fs::remove_dir_all(&self.dir);
    }

    /// A page of this account just loaded: look at it shortly.
    pub fn schedule(&mut self, account_id: &str, now: Instant) {
        self.due
            .insert(account_id.to_string(), (now + RETRIES[0], 0));
    }

    /// Accounts to look at now, with their failed looks so far. They are
    /// off the schedule until [`Avatars::looked`] or the next page load.
    pub fn take_due(&mut self, now: Instant) -> Vec<(String, usize)> {
        let ready: Vec<(String, usize)> = self
            .due
            .iter()
            .filter(|(_, (at, _))| *at <= now)
            .map(|(id, (_, failed))| (id.clone(), *failed))
            .collect();
        for (id, _) in &ready {
            self.due.remove(id);
        }
        ready
    }

    /// Plan the next look. A page load since then has already done so.
    pub fn looked(&mut self, account_id: &str, failed: usize, found: bool, now: Instant) {
        let next = if found {
            (now + REFRESH, 0)
        } else {
            let wait = RETRIES.get(failed + 1).copied().unwrap_or(REFRESH);
            (now + wait, failed + 1)
        };
        self.due.entry(account_id.to_string()).or_insert(next);
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn encode(bytes: &[u8]) -> String {
        base64::engine::general_purpose::STANDARD.encode(bytes)
    }

    fn png(width: u32, height: u32, filler: &[u8]) -> String {
        let mut bytes = b"\x89PNG\r\n\x1a\n\0\0\0\x0dIHDR".to_vec();
        bytes.extend(width.to_be_bytes());
        bytes.extend(height.to_be_bytes());
        bytes.extend(filler);
        format!("{PREFIX}{}", encode(&bytes))
    }

    fn data_dir() -> PathBuf {
        std::env::temp_dir().join(format!("muse-deck-test-{}", uuid::Uuid::new_v4()))
    }

    #[test]
    fn page_output_is_accepted_in_every_encoding() {
        let url = png(96, 96, b"pixels");
        let once = serde_json::to_string(&url).unwrap();
        let twice = serde_json::to_string(&once).unwrap();
        for raw in [&once, &twice, &once.replace('/', "\\/")] {
            assert_eq!(parse(raw).as_deref(), Some(url.as_str()));
        }
    }

    #[test]
    fn anything_but_a_small_png_is_refused() {
        let good = png(96, 96, b"pixels");
        let body = good.strip_prefix(PREFIX).unwrap();
        for bad in [
            String::new(),
            "https://muse.ai/a.png".to_string(),
            format!("data:image/svg+xml;base64,{body}"),
            format!("data:image/svg+xml;base64,{}", encode(b"<svg/>")),
            format!("data:text/html;base64,{body}"),
            format!("data:image/jpeg;base64,{body}"),
            format!("{PREFIX}{}", encode(b"\xff\xd8\xff\xe0 a jpeg in disguise")),
            format!("{PREFIX}{}", encode(b"\x89PNG\r\n\x1a\n")),
            format!("{PREFIX}{}", encode(b"<svg onload=alert(1)>")),
            format!("{good}\" onerror=\"x"),
            format!(" {good}"),
            format!("{good}\n"),
            png(30000, 30000, b"pixels"),
            png(96, 97, b"pixels"),
            png(96, 96, &[0; MAX_DATA_URL]),
        ] {
            assert!(!is_valid(&bad), "accepted {:.60}", bad);
            assert_eq!(parse(&serde_json::to_string(&bad).unwrap()), None);
        }
        for raw in ["", "null", "true", "{}", "[\"x\"]", "\"\\\"\""] {
            assert_eq!(parse(raw), None);
        }
    }

    #[test]
    fn pictures_survive_a_restart_and_go_with_the_account() {
        let dir = data_dir();
        let (a, b) = (png(96, 96, b"a"), png(96, 96, b"b"));
        let mut avatars = Avatars::load(&dir, ["one", "two"].into_iter());
        assert_eq!(avatars.revision("one"), None);
        assert!(avatars.put("one", &a, 0));
        assert!(!avatars.put("one", &a, 0), "same picture is not news");
        assert!(avatars.put("two", &a, 0));
        assert!(avatars.put("two", &b, 0));

        let mut again = Avatars::load(&dir, ["one", "two", "../two"].into_iter());
        assert_eq!(again.get("one").as_deref(), Some(a.as_str()));
        assert_eq!(again.get("two").as_deref(), Some(b.as_str()));
        assert_eq!(again.revision("two"), avatars.revision("two"));
        assert_ne!(again.revision("one"), again.revision("two"));
        assert_eq!(again.revision("../two"), None);

        again.forget("one");
        assert_eq!((again.get("one"), again.revision("one")), (None, None));
        assert!(again.get("two").is_some());
        // Asked for before the removal, answered after it.
        assert!(!again.put("one", &a, 0));
        assert_eq!(again.get("one"), None);
        assert!(again.put("one", &a, again.epoch()));

        again.clear();
        assert_eq!(again.revision("two"), None);
        assert!(!dir.join("avatars").exists());
        let _ = std::fs::remove_dir_all(dir);
    }

    #[test]
    fn a_damaged_file_counts_as_no_picture() {
        let dir = data_dir();
        std::fs::create_dir_all(dir.join("avatars")).unwrap();
        std::fs::write(dir.join("avatars/one.txt"), "https://muse.ai/a.png").unwrap();
        std::fs::write(dir.join("avatars/two.txt"), [0xff, 0xfe]).unwrap();
        let avatars = Avatars::load(&dir, ["one", "two"].into_iter());
        assert_eq!(avatars.revision("one"), None);
        assert_eq!(avatars.revision("two"), None);
        let _ = std::fs::remove_dir_all(dir);
    }

    #[test]
    fn looks_back_off_and_a_page_load_starts_over() {
        let start = Instant::now();
        let mut avatars = Avatars::load(&data_dir(), std::iter::empty());
        assert!(avatars.take_due(start + REFRESH).is_empty());

        avatars.schedule("one", start);
        assert!(avatars.take_due(start).is_empty());
        let mut now = start + RETRIES[0];
        for failed in 0..6 {
            assert_eq!(avatars.take_due(now), vec![("one".to_string(), failed)]);
            assert!(avatars.take_due(now + REFRESH).is_empty(), "taken once");
            avatars.looked("one", failed, false, now);
            let wait = RETRIES.get(failed + 1).copied().unwrap_or(REFRESH);
            assert!(avatars.take_due(now + wait / 2).is_empty());
            now += wait;
        }

        avatars.take_due(now);
        avatars.schedule("one", now);
        avatars.looked("one", 6, true, now);
        assert_eq!(
            avatars.take_due(now + RETRIES[0]),
            vec![("one".to_string(), 0)],
            "the page load wins over the look it overtook"
        );
        avatars.looked("one", 0, true, now);
        assert!(avatars.take_due(now + REFRESH / 2).is_empty());
        assert_eq!(avatars.take_due(now + REFRESH).len(), 1);
    }
}
