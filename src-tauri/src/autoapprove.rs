//! Auto Approve for muse.ai account pages: settings, page scripts and
//! the parsing of what the page reports back.
//!
//! The matching and clicking logic is the upstream browser extension,
//! vendored verbatim in `autoapprove/vendor`. The shell reaches a page
//! only with evaluated scripts, and the page has no way to call the
//! shell: status is pulled, and everything in it is untrusted.

use serde::{Deserialize, Serialize};
use serde_json::Value;
use std::collections::HashSet;
use url::Url;

const SHARED_JS: &str = include_str!("autoapprove/vendor/shared.js");
const GUARD_JS: &str = include_str!("autoapprove/vendor/guard.js");
const CONTENT_JS: &str = include_str!("autoapprove/vendor/content.js");
const BRIDGE_JS: &str = include_str!("autoapprove/vendor/bridge.js");
const SHIM_JS: &str = include_str!("autoapprove/shim.js");

const MAX_ID: usize = 64;
const MAX_HOST: usize = 253;
const MAX_TITLE: usize = 120;
const MAX_POLICY: usize = 200;
const MAX_CHAT: usize = 200;
const MAX_LIST: usize = 500;
const MAX_KEY: usize = 2000;
const MAX_PENDING: usize = 50;
const MAX_LOG: usize = 30;
const MAX_STATUS_CHATS: usize = 200;
const MAX_STATUS_BYTES: usize = 1024 * 1024;
/// Largest time a JavaScript `Date` can hold; beyond it, formatting throws.
const MAX_JS_TIME: u64 = 8_640_000_000_000_000;
/// The one permission type whose rules are tied to a destination site.
const UPLOAD_POLICY: &str = "connector.browser.page.upload";

fn yes() -> bool {
    true
}

#[derive(Debug, Clone, Default, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct SiteRule {
    #[serde(default)]
    pub id: String,
    #[serde(default)]
    pub host: String,
    #[serde(default)]
    pub sub: bool,
    /// Empty means any chat.
    #[serde(default)]
    pub chats: Vec<String>,
    #[serde(default = "yes")]
    pub on: bool,
}

#[derive(Debug, Clone, Default, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ActionRule {
    #[serde(default)]
    pub id: String,
    #[serde(default)]
    pub title: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub policy: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub site: Option<String>,
    #[serde(default)]
    pub sub: bool,
    /// Empty means any chat.
    #[serde(default)]
    pub chats: Vec<String>,
    #[serde(default = "yes")]
    pub on: bool,
}

#[derive(Debug, Clone, Default, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ChatRule {
    #[serde(default)]
    pub id: String,
    #[serde(default)]
    pub name: String,
    #[serde(default = "yes")]
    pub on: bool,
}

/// Trust in one whole chat, known by the id in its address
/// (`muse.ai/thread/<uuid>`). `name` is only a label for the user.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ThreadRule {
    #[serde(default)]
    pub id: String,
    pub thread: String,
    #[serde(default)]
    pub name: String,
    #[serde(default)]
    pub on: bool,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct OpenThread {
    pub thread: String,
    pub name: String,
}

/// The one spelling the page compares with, or None for anything that is
/// not a chat id.
fn thread_id(raw: &str) -> Option<String> {
    let id = uuid::Uuid::try_parse(raw).ok()?.hyphenated().to_string();
    raw.eq_ignore_ascii_case(&id).then_some(id)
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", default)]
pub struct Settings {
    pub enabled: bool,
    /// "trusted" | "all"
    pub mode: String,
    pub prefer_always: bool,
    pub open_background: bool,
    pub include_actions: bool,
    pub sites: Vec<SiteRule>,
    pub actions: Vec<ActionRule>,
    pub chats: Vec<ChatRule>,
    pub threads: Vec<ThreadRule>,
}

impl Default for Settings {
    fn default() -> Self {
        Settings {
            enabled: false,
            mode: "trusted".to_string(),
            prefer_always: true,
            open_background: true,
            include_actions: false,
            sites: Vec::new(),
            actions: Vec::new(),
            chats: Vec::new(),
            threads: Vec::new(),
        }
    }
}

#[derive(Debug, Clone, Default, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", default)]
pub struct PendingItem {
    pub key: String,
    pub host: String,
    pub chat: String,
    pub title: String,
    pub action: String,
    pub policy: String,
    pub site: String,
    pub purchase: bool,
}

#[derive(Debug, Clone, Default, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", default)]
pub struct LogItem {
    /// Unix time in milliseconds.
    pub ts: u64,
    pub host: String,
    pub chat: String,
    pub title: String,
    pub action: String,
    pub site: String,
    /// "allowed" | "pending" | "handled"
    pub result: String,
    /// "always" | "once" | ""
    pub kind: String,
}

#[derive(Debug, Clone, Default, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", default)]
pub struct PageStatus {
    pub ready: bool,
    pub approvals: u64,
    pub pending: Vec<PendingItem>,
    pub log: Vec<LogItem>,
    pub chats: Vec<String>,
    /// The chat open in the page, if its address names one.
    pub thread: Option<OpenThread>,
}

/// Bidi controls can make a displayed name read as a different one.
/// Zero-width joiners stay: emoji in chat names need them, and removing
/// them would stop the name matching the page's.
fn is_unsafe_char(c: char) -> bool {
    c.is_control()
        || matches!(c, '\u{061C}' | '\u{200E}' | '\u{200F}' | '\u{202A}'..='\u{202E}' | '\u{2066}'..='\u{2069}')
}

/// Same whitespace folding as the page scripts, so stored names keep
/// matching the names the page reads.
fn clean(text: &str, max: usize) -> String {
    let visible: String = text
        .chars()
        .filter(|c| c.is_whitespace() || !is_unsafe_char(*c))
        .collect();
    let folded = visible.split_whitespace().collect::<Vec<_>>().join(" ");
    let cut: String = folded.chars().take(max).collect();
    cut.trim_end().to_string()
}

/// Lowercase host name from a pasted address or name; None when it is
/// not a DNS name with a letters-only top-level domain.
fn normalize_host(input: &str) -> Option<String> {
    let text = clean(input, 4096).to_lowercase();
    let text = text.strip_prefix("*.").unwrap_or(&text);
    let host = if text.contains("://") {
        Url::parse(text).ok()?.host_str()?.to_string()
    } else {
        text.split(['/', '?', '#', ':']).next()?.to_string()
    };
    let host = host.strip_suffix('.').unwrap_or(&host);
    let labels: Vec<&str> = host.split('.').collect();
    let (tld, names) = labels.split_last()?;
    let label_ok = |l: &&str| {
        (1..=63).contains(&l.len())
            && !l.starts_with('-')
            && !l.ends_with('-')
            && l.bytes()
                .all(|b| b.is_ascii_lowercase() || b.is_ascii_digit() || b == b'-')
    };
    let valid = host.len() <= MAX_HOST
        && !names.is_empty()
        && names.iter().all(label_ok)
        && (2..=63).contains(&tld.len())
        && tld.bytes().all(|b| b.is_ascii_lowercase());
    valid.then(|| host.to_string())
}

/// None when a rule was limited to chats but no usable name is left: an
/// empty list means "any chat", so keeping the rule would widen it.
fn clean_scope(chats: Vec<String>) -> Option<Vec<String>> {
    let limited = !chats.is_empty();
    let kept: Vec<String> = chats
        .iter()
        .map(|c| clean(c, MAX_CHAT))
        .filter(|c| !c.is_empty())
        .take(MAX_LIST)
        .collect();
    (!limited || !kept.is_empty()).then_some(kept)
}

/// The UI addresses rules by id, so each must be present and unique.
fn clean_id(id: &str, seen: &mut HashSet<String>) -> String {
    let mut id = clean(id, MAX_ID);
    if id.is_empty() || seen.contains(&id) {
        id = uuid::Uuid::new_v4().to_string();
    }
    seen.insert(id.clone());
    id
}

fn clean_action(rule: ActionRule) -> Option<ActionRule> {
    let title = clean(&rule.title, MAX_TITLE);
    let raw_policy = rule.policy.unwrap_or_default();
    let policy = clean(&raw_policy, MAX_POLICY);
    let raw_site = rule.site.unwrap_or_default();
    let site = normalize_host(&raw_site);
    // A rule without a site covers every site, so a bad one cannot just
    // be blanked.
    if site.is_none() && !raw_site.trim().is_empty() {
        return None;
    }
    if title.is_empty() {
        // The rule then matches by permission type alone, which must be
        // whole, and an upload one needs its destination.
        let whole = !policy.is_empty() && policy == raw_policy && !policy.contains(' ');
        if !whole || (policy == UPLOAD_POLICY && site.is_none()) {
            return None;
        }
    }
    Some(ActionRule {
        id: rule.id,
        title,
        policy: (!policy.is_empty()).then_some(policy),
        sub: rule.sub && site.is_some(),
        site,
        chats: clean_scope(rule.chats)?,
        on: rule.on,
    })
}

/// Rust counterpart of the vendored `AAM.sanitizeSettings`, stricter
/// where dropping a bad value would make a rule cover more than before.
pub fn sanitize(settings: Settings) -> Settings {
    let mut ids = HashSet::new();
    let sites = settings
        .sites
        .into_iter()
        .filter_map(|rule| {
            Some(SiteRule {
                host: normalize_host(&rule.host)?,
                chats: clean_scope(rule.chats)?,
                ..rule
            })
        })
        .take(MAX_LIST)
        .map(|rule| SiteRule {
            id: clean_id(&rule.id, &mut ids),
            ..rule
        })
        .collect();
    let actions = settings
        .actions
        .into_iter()
        .filter_map(clean_action)
        .take(MAX_LIST)
        .map(|rule| ActionRule {
            id: clean_id(&rule.id, &mut ids),
            ..rule
        })
        .collect();
    let chats = settings
        .chats
        .into_iter()
        .map(|rule| ChatRule {
            name: clean(&rule.name, MAX_CHAT),
            ..rule
        })
        .filter(|rule| !rule.name.is_empty())
        .take(MAX_LIST)
        .map(|rule| ChatRule {
            id: clean_id(&rule.id, &mut ids),
            ..rule
        })
        .collect();
    let mut seen = HashSet::new();
    let threads = settings
        .threads
        .into_iter()
        .filter_map(|rule| {
            Some(ThreadRule {
                thread: thread_id(&rule.thread)?,
                name: clean(&rule.name, MAX_CHAT),
                ..rule
            })
        })
        .filter(|rule| seen.insert(rule.thread.clone()))
        .take(MAX_LIST)
        .map(|rule| ThreadRule {
            id: clean_id(&rule.id, &mut ids),
            ..rule
        })
        .collect();
    let mode = if settings.mode == "all" {
        "all"
    } else {
        "trusted"
    };
    Settings {
        mode: mode.to_string(),
        sites,
        actions,
        chats,
        threads,
        ..settings
    }
}

/// Installs the dormant page hook. The upstream scripts sit inside
/// functions so nothing runs until the hook starts them, and so their
/// `chrome` is the shim's object, never a page global. `module`,
/// `require` and `I18N` are shadowed because upstream probes for them:
/// a page global of that name would otherwise receive or replace the
/// approval logic. `console` is the shim's too, so upstream messages do
/// not reach the page's console. `harden` tightens the approval rules
/// and must run before content.js, which copies members out of them and
/// starts scanning as soon as it loads.
pub fn init_script(allow_loopback: bool) -> String {
    [
        "(function(){",
        "'use strict';",
        &format!("var allowLoopback = {allow_loopback};"),
        "function loadCore(chrome, console, harden){",
        "var module, require, I18N;",
        SHARED_JS,
        GUARD_JS,
        "harden(AAM, AAG);",
        CONTENT_JS,
        "return AAM;",
        "}",
        "function loadBridge(console){",
        "var module, require;",
        BRIDGE_JS,
        "}",
        SHIM_JS,
        "})();\n",
    ]
    .join("\n")
}

/// JSON that is also safe as a JavaScript expression in any script
/// context. The replaced characters can only occur inside JSON strings.
fn js_literal<T: Serialize>(value: &T) -> String {
    serde_json::to_string(value)
        .unwrap_or_else(|_| "null".to_string())
        .replace('<', "\\u003c")
        .replace('>', "\\u003e")
        .replace('&', "\\u0026")
        .replace('\u{2028}', "\\u2028")
        .replace('\u{2029}', "\\u2029")
}

/// Rules hold private chat names, and the page may navigate between the
/// shell's host check and the evaluation, so the script checks again.
fn call_hook(method: &str, argument: &str) -> String {
    format!(
        "(function(){{ var h = location.hostname; \
         if (!(h === 'muse.ai' || h.endsWith('.muse.ai') || h === '127.0.0.1' || h === 'localhost')) return false; \
         return !!window.__museDeckApprove && window.__museDeckApprove.{method}({argument}) === true; }})();"
    )
}

pub fn apply_script(settings: &Settings) -> String {
    call_hook("apply", &js_literal(settings))
}

/// Evaluates to true when the page accepted the key, and to false when
/// it refused (the card is no longer waiting, or auto approve is off),
/// the hook is absent, or the page is not a muse.ai one.
pub fn once_script(key: &str) -> String {
    call_hook("once", &js_literal(&key))
}

/// Upstream cuts titles by UTF-16 unit, which can split an emoji.
/// `JSON.stringify` writes the half as a lone `\udXXX` escape that
/// serde_json rejects, so it is replaced before leaving the page.
pub const STATUS_SCRIPT: &str = r"(function(){ try {
  var hook = window.__museDeckApprove;
  var json = hook ? hook.status(true) : null;
  return typeof json === 'string'
    ? json.replace(/\\(u[dD][89a-fA-F][0-9a-fA-F]{2}|[\s\S])/g, function (all, code) { return code.length > 1 ? '\\ufffd' : all; })
    : null;
} catch (e) { return null; } })()";

fn text(item: &Value, field: &str, max: usize) -> String {
    clean(item[field].as_str().unwrap_or(""), max)
}

fn number(value: &Value) -> u64 {
    // A float-to-int `as` cast saturates, so hostile values stay defined.
    value
        .as_u64()
        .or_else(|| value.as_f64().map(|n| n as u64))
        .unwrap_or(0)
}

fn items(value: &Value) -> impl Iterator<Item = &Value> {
    value.as_array().into_iter().flatten()
}

fn pending_item(item: &Value) -> Option<PendingItem> {
    // The key is only ever sent back to the page, which compares it
    // exactly: it is kept as is, or the item could never be allowed.
    let key = item["key"].as_str()?;
    if key.is_empty() || key.chars().count() > MAX_KEY {
        return None;
    }
    Some(PendingItem {
        key: key.to_string(),
        host: text(item, "host", MAX_HOST),
        chat: text(item, "chat", MAX_CHAT),
        title: text(item, "title", MAX_TITLE),
        action: text(item, "action", MAX_TITLE),
        policy: text(item, "policy", MAX_POLICY),
        site: text(item, "site", MAX_HOST),
        // Unknown counts as a purchase: those never get a lasting rule.
        purchase: item["purchase"].as_bool().unwrap_or(true),
    })
}

fn log_item(item: &Value) -> Option<LogItem> {
    let result = item["result"].as_str()?;
    if !["allowed", "pending", "handled"].contains(&result) {
        return None;
    }
    let kind = item["kind"].as_str().unwrap_or("");
    Some(LogItem {
        ts: number(&item["ts"]).min(MAX_JS_TIME),
        host: text(item, "host", MAX_HOST),
        chat: text(item, "chat", MAX_CHAT),
        title: text(item, "title", MAX_TITLE),
        action: text(item, "action", MAX_TITLE),
        site: text(item, "site", MAX_HOST),
        result: result.to_string(),
        kind: if ["always", "once"].contains(&kind) {
            kind.to_string()
        } else {
            String::new()
        },
    })
}

/// Reads the `eval_with_callback` output of [`STATUS_SCRIPT`]. Platforms
/// differ in how often they JSON-encode the returned string. A malformed
/// entry is skipped instead of failing the whole status.
pub fn parse_status(raw: &str) -> Option<PageStatus> {
    if raw.len() > MAX_STATUS_BYTES {
        return None;
    }
    let mut value: Value = serde_json::from_str(raw).ok()?;
    for _ in 0..2 {
        if let Value::String(inner) = &value {
            value = serde_json::from_str(inner).ok()?;
        }
    }
    if !value.is_object() {
        return None;
    }
    Some(PageStatus {
        ready: value["ready"].as_bool().unwrap_or(false),
        approvals: number(&value["approvals"]),
        pending: items(&value["pending"])
            .filter_map(pending_item)
            .take(MAX_PENDING)
            .collect(),
        log: items(&value["log"])
            .filter_map(log_item)
            .take(MAX_LOG)
            .collect(),
        chats: items(&value["chats"])
            .filter_map(Value::as_str)
            .map(|c| clean(c, MAX_CHAT))
            .filter(|c| !c.is_empty())
            .take(MAX_STATUS_CHATS)
            .collect(),
        thread: value["thread"]["thread"]
            .as_str()
            .and_then(thread_id)
            .map(|thread| OpenThread {
                thread,
                name: text(&value["thread"], "name", MAX_CHAT),
            }),
    })
}

/// Loopback is for the local smoke tests only.
pub fn host_allowed(url: &Url, allow_loopback: bool) -> bool {
    let Some(host) = url.host_str() else {
        return false;
    };
    match url.scheme() {
        "https" => host == "muse.ai" || host.ends_with(".muse.ai"),
        "http" => allow_loopback && (host == "127.0.0.1" || host == "localhost"),
        _ => false,
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    fn settings(value: Value) -> Settings {
        sanitize(serde_json::from_value(value).unwrap())
    }

    #[test]
    fn defaults_are_off_and_old_json_loads() {
        let old: Settings = serde_json::from_str("{}").unwrap();
        assert_eq!(old, Settings::default());
        assert!(!old.enabled && !old.include_actions);
        assert!(old.prefer_always && old.open_background);
        assert_eq!(old.mode, "trusted");
        assert_eq!(sanitize(old.clone()), old);
    }

    #[test]
    fn json_is_camel_case_and_skips_missing_options() {
        let s = settings(json!({ "actions": [{ "id": "a", "title": "Send mail" }] }));
        let out = serde_json::to_value(&s).unwrap();
        assert_eq!(out["preferAlways"], true);
        assert_eq!(out["openBackground"], true);
        assert_eq!(out["includeActions"], false);
        let action = out["actions"][0].as_object().unwrap();
        assert!(!action.contains_key("policy") && !action.contains_key("site"));
        assert_eq!(action["on"], true);
    }

    #[test]
    fn hosts_are_normalized_or_rejected() {
        for (input, expected) in [
            ("Example.COM", Some("example.com")),
            (" *.example.com ", Some("example.com")),
            (
                "https://user:pw@Sub.Example.com:8443/a?b#c",
                Some("sub.example.com"),
            ),
            ("example.com/path", Some("example.com")),
            ("example.com:443", Some("example.com")),
            ("example.com.", Some("example.com")),
            ("\u{202E}example.com", Some("example.com")),
            ("", None),
            ("localhost", None),
            ("127.0.0.1", None),
            ("https://[::1]/", None),
            ("exa mple.com", None),
            ("-bad.com", None),
            ("a..com", None),
            ("javascript:alert(1)", None),
            ("<b>.com", None),
        ] {
            assert_eq!(normalize_host(input).as_deref(), expected, "{input}");
        }
        assert_eq!(normalize_host(&format!("{}com", "a.".repeat(150))), None);
    }

    #[test]
    fn sanitize_fixes_mode_ids_and_sizes() {
        let site = json!({ "id": "same", "host": "a.com", "on": false });
        let s = settings(json!({
            "enabled": true,
            "mode": "everything",
            "sites": vec![site; 600],
            "chats": [{ "name": "x".repeat(900) }, { "name": " \u{202E} " }],
            "actions": [{ "title": "t".repeat(900), "policy": "p".repeat(900) }],
        }));
        assert!(s.enabled);
        assert_eq!(s.mode, "trusted");
        assert_eq!(s.sites.len(), MAX_LIST);
        assert!(s.sites.iter().all(|r| !r.on));
        let ids: HashSet<_> = s.sites.iter().map(|r| &r.id).collect();
        assert_eq!(ids.len(), MAX_LIST);
        assert!(ids.contains(&"same".to_string()));
        assert_eq!(s.chats.len(), 1);
        assert_eq!(s.chats[0].name.len(), MAX_CHAT);
        assert_eq!(s.actions[0].title.len(), MAX_TITLE);
        assert_eq!(s.actions[0].policy.as_ref().unwrap().len(), MAX_POLICY);
        assert_eq!(sanitize(s.clone()), s, "a second pass changes nothing");
        assert_eq!(settings(json!({ "mode": "all" })).mode, "all");
    }

    #[test]
    fn sanitize_never_widens_a_rule() {
        let s = settings(json!({
            "sites": [
                { "host": "a.com", "chats": ["", "\u{202E}"] },
                { "host": "b.com", "chats": ["", "Trip"] },
            ],
            "actions": [
                { "title": "Upload", "site": "not a host" },
                { "title": "", "policy": "p".repeat(201) },
                { "title": "", "policy": "two words" },
                { "title": "", "policy": UPLOAD_POLICY },
                { "title": "" },
                { "title": "", "policy": UPLOAD_POLICY, "site": "C.com", "sub": true },
                { "title": "", "policy": "connector.gmail.send", "sub": true },
            ],
        }));
        assert_eq!(s.sites.len(), 1);
        assert_eq!(s.sites[0].chats, ["Trip"]);
        assert_eq!(s.actions.len(), 2);
        assert_eq!(s.actions[0].site.as_deref(), Some("c.com"));
        assert!(s.actions[0].sub);
        assert!(!s.actions[1].sub, "subdomains mean nothing without a site");
    }

    #[test]
    fn scripts_escape_hostile_strings() {
        let hostile = "a\"b'c\\</script><!--\u{2028}\u{2029}\n`${x}`";
        let mut s = Settings::default();
        s.chats.push(ChatRule {
            id: "1".into(),
            name: hostile.into(),
            on: true,
        });
        for script in [apply_script(&s), once_script(hostile)] {
            for bad in ["</script", "<!--", "\u{2028}", "\u{2029}", "\n"] {
                assert!(!script.contains(bad), "{bad:?} in {script}");
            }
            assert!(script.contains(r#"a\"b'c\\\u003c/script\u003e"#));
        }
        let literal = js_literal(&hostile);
        assert_eq!(serde_json::from_str::<String>(&literal).unwrap(), hostile);
    }

    #[test]
    fn page_calls_check_the_host_before_the_hook() {
        for script in [apply_script(&Settings::default()), once_script("k")] {
            let guard = script.find("h.endsWith('.muse.ai')").unwrap();
            assert!(guard < script.find("window.__museDeckApprove").unwrap());
            assert!(script.contains("h === 'localhost')) return false;"));
        }
        assert!(once_script("k").contains(
            "return !!window.__museDeckApprove && window.__museDeckApprove.once(\"k\") === true;"
        ));
    }

    #[test]
    fn init_script_holds_every_part_in_order() {
        let script = init_script(false);
        let mut from = 0;
        for part in [
            "'use strict';\nvar allowLoopback = false;\nfunction loadCore(chrome, console, harden){",
            SHARED_JS,
            GUARD_JS,
            "\nharden(AAM, AAG);\n",
            CONTENT_JS,
            "\nreturn AAM;\n}\nfunction loadBridge(console){",
            BRIDGE_JS,
            SHIM_JS,
            "\n})();\n",
        ] {
            from += script[from..].find(part).expect("part missing") + part.len();
        }
        assert_eq!(from, script.len());
        assert!(init_script(true).contains("var allowLoopback = true;"));
    }

    #[test]
    fn host_check_precedes_storage_access() {
        // Comments may name either one; only code order counts.
        let code: String = SHIM_JS
            .lines()
            .filter(|l| !l.trim_start().starts_with("//"))
            .collect::<Vec<_>>()
            .join("\n");
        let host = code
            .find("if (!isMuse && !isTestPage) return;")
            .expect("no host check");
        let storage = code.find("localStorage").expect("no storage use");
        assert!(host < storage);
    }

    #[test]
    fn status_parses_at_every_encoding_depth() {
        let status = json!({
            "ready": true, "approvals": 3.0,
            "pending": [{ "key": "a.com|Trip", "host": "a.com", "chat": "Trip", "purchase": false }],
            "log": [{ "ts": 1_700_000_000_000u64, "host": "a.com", "result": "allowed", "kind": "once" }],
            "chats": ["Trip"],
        })
        .to_string();
        let once = serde_json::to_string(&status).unwrap();
        let twice = serde_json::to_string(&once).unwrap();
        let parsed = parse_status(&status).unwrap();
        assert!(parsed.ready && !parsed.pending[0].purchase);
        assert_eq!(parsed.approvals, 3);
        assert_eq!(parsed.log[0].ts, 1_700_000_000_000);
        assert_eq!(parsed.log[0].kind, "once");
        assert_eq!(parsed.chats, ["Trip"]);
        assert_eq!(parse_status(&once).as_ref(), Some(&parsed));
        assert_eq!(parse_status(&twice).as_ref(), Some(&parsed));
        let thrice = serde_json::to_string(&twice).unwrap();
        assert_eq!(parse_status(&thrice), None);
    }

    #[test]
    fn status_rejects_what_is_not_a_status() {
        for raw in ["", "null", "\"null\"", "1", "[]", "undefined", "{", "\"{\""] {
            assert_eq!(parse_status(raw), None, "{raw}");
        }
        assert_eq!(parse_status(&"[".repeat(100_000)), None);
        let huge = json!({ "chats": ["x".repeat(MAX_STATUS_BYTES)] }).to_string();
        assert_eq!(parse_status(&huge), None);
    }

    #[test]
    fn status_caps_and_cleans_hostile_content() {
        let long = format!("\u{202E}\u{0007}{}", "x".repeat(400));
        let item = json!({
            "key": "k\u{202E}", "host": long, "chat": long, "title": long,
            "action": long, "policy": long, "site": long, "ts": 1e300,
            "result": "handled", "kind": "<b>",
        });
        let mut pending = vec![
            json!(null),
            json!({ "host": "no-key.com" }),
            json!({ "key": "" }),
        ];
        pending.extend(vec![item.clone(); 80]);
        let mut log = vec![json!("nope"), json!({ "result": "<script>" })];
        log.extend(vec![item; 80]);
        let raw = json!({
            "ready": "yes", "approvals": -5, "pending": pending, "log": log,
            "chats": vec![long.clone(); 300],
        })
        .to_string();
        let status = parse_status(&raw).unwrap();
        assert!(!status.ready);
        assert_eq!(status.approvals, 0);
        assert_eq!(status.pending.len(), MAX_PENDING);
        assert_eq!(status.log.len(), MAX_LOG);
        assert_eq!(status.chats.len(), MAX_STATUS_CHATS);
        let p = &status.pending[0];
        assert_eq!(p.key, "k\u{202E}", "the page compares keys exactly");
        assert!(p.purchase, "unknown is treated as a purchase");
        assert_eq!(p.host, "x".repeat(MAX_HOST));
        assert_eq!(p.title, "x".repeat(MAX_TITLE));
        assert_eq!(p.policy, "x".repeat(MAX_POLICY));
        assert_eq!(status.chats[0], "x".repeat(MAX_CHAT));
        assert_eq!(status.log[0].ts, MAX_JS_TIME);
        assert_eq!(status.log[0].kind, "");
    }

    #[test]
    fn joined_emoji_survive_cleaning() {
        let name = "Family \u{1F468}\u{200D}\u{1F469}";
        assert_eq!(clean(name, MAX_CHAT), name);
    }

    #[test]
    fn only_muse_pages_are_allowed() {
        let check = |u: &str, loopback| host_allowed(&Url::parse(u).unwrap(), loopback);
        for url in ["https://muse.ai/", "https://app.muse.ai/chat"] {
            assert!(check(url, false), "{url}");
        }
        for url in [
            "http://muse.ai/",
            "https://notmuse.ai/",
            "https://muse.ai.evil.com/",
            "https://evil.com/#muse.ai",
            "https://muse.ai@evil.com/",
            "https://127.0.0.1/",
            "http://127.0.0.1.evil.com/",
            "about:blank",
            "data:text/html,muse.ai",
        ] {
            assert!(!check(url, true), "{url}");
        }
        assert!(check("http://127.0.0.1:9000/", true));
        assert!(!check("http://127.0.0.1:9000/", false));
    }

    #[test]
    fn chat_ids_are_checked_and_deduplicated() {
        const ID: &str = "4eac091d-1341-4b61-bf57-a3ee34d5cb80";
        let raw = json!({ "threads": [
            { "thread": ID.to_uppercase(), "name": "Trip\u{202E}", "on": true },
            { "thread": ID, "name": "again", "on": true },
            { "thread": "", "on": true },
            { "thread": "../x", "on": true },
            { "thread": ID.replace('-', ""), "on": true },
        ]});
        let s = sanitize(serde_json::from_value(raw).unwrap());
        assert_eq!(s.threads.len(), 1);
        assert_eq!(s.threads[0].thread, ID);
        assert_eq!(s.threads[0].name, "Trip");

        let status = |thread: Value| parse_status(&json!({ "thread": thread }).to_string());
        let open = status(json!({ "thread": ID, "name": "Trip" }))
            .unwrap()
            .thread;
        assert_eq!(open.unwrap().thread, ID);
        assert!(status(json!({ "thread": "x" })).unwrap().thread.is_none());
        assert!(status(Value::Null).unwrap().thread.is_none());
    }
}
