// Stands in for the chrome.* APIs the vendored Auto Approve scripts expect, and
// installs window.__museDeckApprove, the only thing the app shell talks to.
//
// A plain statement fragment: autoapprove.rs places it inside a function that
// also provides `allowLoopback`, `loadCore(chrome, console, harden)`, which calls
// harden(AAM, AAG) before content.js runs, and `loadBridge(console)`.
// It runs at document start on every page of an account webview, so nothing here
// may assume that the DOM exists. The page can call the hook and rewrite
// localStorage: both only reach what the page could already do by clicking its
// own buttons, but neither may make the hook throw.

// First, before touching storage: account webviews also visit other sites.
if (window.top !== window) return;
const isMuse = location.protocol === 'https:' && /^(?:[a-z0-9-]+\.)*muse\.ai$/.test(location.hostname);
const isTestPage = allowLoopback && location.protocol === 'http:' && /^(?:localhost|127\.0\.0\.1|\[::1\])$/.test(location.hostname);
if (!isMuse && !isTestPage) return;

const HOOK = '__museDeckApprove';
if (Object.prototype.hasOwnProperty.call(window, HOOK)) return;

const STORE_KEY = '__museDeckApprove';
const PURCHASE_PREFIX = 'purchasePolicy:';
// localStorage quota is shared with muse itself, so only recent rows survive a reload.
const MAX_SAVED_LOG = 50;
const MAX_SAVED_POLICIES = 500;
const MAX_PENDING = 50;
const MAX_LOG = 30;
const MAX_CHATS = 200;
// An unused "just this once" must not approve a similar card (maybe a purchase) much later.
const ONCE_TTL_MS = 60 * 1000;
const NO_STATUS = '{"ready":false,"approvals":0,"pending":[],"log":[],"chats":[],"thread":null}';

// Captured before page scripts run.
const { parse, stringify } = JSON;
const clone = value => (value === undefined ? undefined : parse(stringify(value)));
const isObject = value => !!value && typeof value === 'object' && !Array.isArray(value);
const has = (object, key) => Object.prototype.hasOwnProperty.call(object, key);
const text = (value, max) => (typeof value === 'string' ? value.slice(0, max) : '');
const list = value => (Array.isArray(value) ? value : []);
const strings = value => list(value).filter(v => typeof v === 'string' && v);
const count = value => (Number.isSafeInteger(value) && value > 0 ? value : 0);
const warn = (what, error) => console.warn('[Muse Deck] auto approve: ' + what, error);

// Same content in a different key order is not a change.
function same(a, b) {
  if (a === b) return true;
  if (!a || !b || typeof a !== 'object' || typeof b !== 'object' || Array.isArray(a) !== Array.isArray(b)) return false;
  const keys = Object.keys(a);
  return keys.length === Object.keys(b).length && keys.every(k => has(b, k) && same(a[k], b[k]));
}

// ---- chrome.storage ----

const listeners = [];

// Delivered synchronously, so turning the feature off takes effect before any
// timer or promise of the vendored script can run.
function emit(changes, area) {
  if (!Object.keys(changes).length) return;
  for (const listener of listeners) {
    try {
      listener(clone(changes), area);
    } catch (error) {
      warn('listener failed', error);
    }
  }
}

function write(area, name, patch) {
  const changes = {};
  for (const [key, value] of Object.entries(patch)) {
    if (value === undefined || (has(area, key) && same(area[key], value))) continue;
    changes[key] = { ...(has(area, key) && { oldValue: area[key] }), newValue: clone(value) };
    area[key] = changes[key].newValue;
  }
  if (name === 'local') save(changes);
  emit(changes, name);
}

function drop(area, name, keys) {
  const changes = {};
  for (const key of Array.isArray(keys) ? keys : [keys]) {
    if (!has(area, key)) continue;
    changes[key] = { oldValue: area[key] };
    delete area[key];
  }
  if (name === 'local') save(changes);
  emit(changes, name);
}

function read(area, query) {
  if (query == null) return clone(area);
  if (isObject(query)) return clone({ ...query, ...pick(area, Object.keys(query)) });
  return clone(pick(area, Array.isArray(query) ? query : [query]));
}

const pick = (area, keys) => Object.fromEntries(keys.filter(k => has(area, k)).map(k => [k, area[k]]));

function storageArea(area, name, beforeSet = () => {}) {
  const settle = (work, callback) => {
    const done = Promise.resolve().then(work);
    if (typeof callback === 'function') done.then(callback).catch(error => warn('callback failed', error));
    return done;
  };
  return {
    get(query, callback) {
      if (typeof query === 'function') return this.get(null, query);
      return settle(() => read(area(), query), callback);
    },
    set(values, callback) {
      const patch = clone(values);
      return settle(() => {
        beforeSet(patch);
        write(area(), name, patch);
      }, callback);
    },
    remove(keys, callback) {
      return settle(() => drop(area(), name, keys), callback);
    },
  };
}

// ---- local: activity, kept per account in the page's own localStorage ----

let localState = null;
const local = () => localState || (localState = loadLocal());

// The vendored script does arithmetic and spreads on these fields, and one wrongly
// typed value would fail every later write, so rows are rebuilt field by field.
function savedRow(row) {
  if (!isObject(row) || typeof row.key !== 'string' || !['allowed', 'pending', 'handled'].includes(row.result)) return null;
  const out = { ts: count(row.ts), purchase: typeof row.purchase === 'boolean' ? row.purchase : null, mixed: row.mixed === true };
  for (const key of ['key', 'host', 'chat', 'title', 'action', 'approvalId', 'policy', 'approvalHost', 'site', 'result', 'kind']) {
    if (typeof row[key] === 'string') out[key] = row[key];
  }
  if (isObject(row.waitingInput)) out.waitingInput = row.waitingInput;
  if (row.inputChanged === true) out.inputChanged = true;
  if (strings(row.conflictsWith).length) out.conflictsWith = strings(row.conflictsWith);
  return out;
}

function persistent(state) {
  const out = {
    log: list(state.log).slice(0, MAX_SAVED_LOG).map(savedRow).filter(Boolean),
    museChats: strings(state.museChats).slice(0, MAX_CHATS),
    approvals: count(state.approvals),
  };
  const policies = Object.keys(state).filter(k => k.startsWith(PURCHASE_PREFIX) && state[k]);
  for (const key of policies.slice(0, MAX_SAVED_POLICIES)) out[key] = 1;
  return out;
}

function loadLocal() {
  try {
    const stored = parse(localStorage.getItem(STORE_KEY));
    // Going through persistent() also drops an allowOnce someone put there.
    if (isObject(stored)) return persistent(stored);
  } catch {
    // Unreadable or blocked storage only costs the history.
  }
  return persistent({});
}

function save(changes) {
  if (!Object.keys(changes).some(k => k === 'log' || k === 'museChats' || k === 'approvals' || k.startsWith(PURCHASE_PREFIX))) return;
  try {
    localStorage.setItem(STORE_KEY, stringify(persistent(local())));
  } catch {
    // Quota or blocked storage: the session keeps working from memory.
  }
}

// ---- sync: settings, memory only, always pushed by the app ----

const OFF = { enabled: false, mode: 'trusted', preferAlways: true, openBackground: true, includeActions: false, lang: 'auto', sites: [], actions: [], chats: [], threads: [] };
let syncState = clone(OFF);
let wantAlways = true;

// Title -> permission type, learned by the vendored script (linkActionPolicy) for
// rules saved without one. The app does not know about them, and the script learns
// each title once per page, so they are put back into every settings push.
const learnedPolicies = new Map();

function learnPolicies(patch) {
  for (const rule of list(patch.actions)) {
    const before = syncState.actions.find(a => a.id === rule.id);
    if (before && !before.policy && rule.title && typeof rule.policy === 'string' && rule.policy) learnedPolicies.set(rule.title, rule.policy);
  }
}

function normalize(raw) {
  const on = isObject(raw) && raw.enabled === true;
  // Off also drops every rule: a click waiting for muse's menu to open re-checks
  // the rules, not `enabled`, right before it fires.
  if (!on) return clone(OFF);
  const rules = (value, field) => list(value)
    .filter(r => isObject(r) && typeof r[field] === 'string')
    .map(r => ({ ...clone(r), on: r.on !== false, ...(field !== 'name' && field !== 'thread' && { sub: r.sub === true, chats: strings(r.chats) }) }));
  const flag = key => (typeof raw[key] === 'boolean' ? raw[key] : OFF[key]);
  return {
    ...clone(OFF),
    enabled: true,
    mode: raw.mode === 'all' ? 'all' : 'trusted',
    preferAlways: flag('preferAlways'),
    openBackground: flag('openBackground'),
    includeActions: flag('includeActions'),
    sites: rules(raw.sites, 'host'),
    chats: rules(raw.chats, 'name'),
    threads: rules(raw.threads, 'thread'),
    actions: rules(raw.actions, 'title').map(a => (!a.policy && a.title && learnedPolicies.has(a.title) ? { ...a, policy: learnedPolicies.get(a.title) } : a)),
  };
}

// ---- runtime and start ----

let pendingItems = [];

const chrome = {
  storage: {
    sync: storageArea(() => syncState, 'sync', learnPolicies),
    local: storageArea(local, 'local'),
    onChanged: { addListener(listener) { listeners.push(listener); } },
  },
  runtime: {
    id: 'muse-deck',
    sendMessage(message) {
      if (message?.type === 'pending') pendingItems = clone(list(message.items));
      return Promise.resolve();
    },
  },
};

// ---- the open chat ----

// "Everything in this chat" goes by the address of the open chat, which card text
// cannot forge, unlike the source name upstream reads from the card.
const THREAD_RE = /^\/thread\/([0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12})\/?$/i;
// Muse changes the address before it has replaced the cards of the previous chat.
const THREAD_SETTLE_MS = 3000;
const MAX_THREAD_CARDS = 2000;
let thread = '';
let threadSince = 0;
const threadOfCard = new Map(); // approval id -> chat it was first seen in, '' for a page that is no chat

const openThread = () => (THREAD_RE.exec(location.pathname)?.[1] ?? '').toLowerCase();
const threadTrusted = id => !!id && syncState.threads.some(r => r.on && r.thread === id);

// Muse's own "Always allow" outlives the chat, so it is never picked in a chat that
// is trusted as a whole: that trust must not reach other chats.
const alwaysAllowed = trusted => wantAlways && !trusted;

// Every card counts, also one that cannot be approved now: it may linger into a chat
// where it could be.
function recordCards() {
  for (const e of document.querySelectorAll('[data-maa-approval-id]')) {
    const id = e.getAttribute('data-maa-approval-id');
    if (!id || threadOfCard.has(id)) continue;
    threadOfCard.set(id, thread);
    if (threadOfCard.size > MAX_THREAD_CARDS) threadOfCard.delete(threadOfCard.keys().next().value);
  }
}

function syncThread() {
  const now = openThread();
  if (now !== thread) {
    thread = now;
    threadSince = Date.now();
  }
  recordCards();
  if (syncState.enabled) write(syncState, 'sync', { preferAlways: alwaysAllowed(threadTrusted(thread)) });
}

// Runs inside the address change, so cards not recorded yet are still the old chat's.
function onNavigate() {
  recordCards();
  syncThread();
}

// What muse calls the open chat: its sidebar link, or the page title.
function isOwnName(aam, name) {
  const link = document.querySelector(`a[href="/thread/${thread}"]`);
  const names = [
    link?.querySelector('[title]')?.getAttribute('title'),
    link?.textContent,
    document.title,
    text(document.title, 500).replace(/\s+[-–—|·]\s+Muse$/i, ''),
  ];
  return names.some(n => aam.cleanText(n) === name);
}

// Upstream's word list is short and skips cards that name a site. Holding a card too
// many costs one click here; paying for one unseen does not undo.
const PAY_RE = /\b(?:pay|payment|purchase|buy|order|check ?out|subscribe|subscription|donate|donation|top ?up|(?:mem)?bayar|pembayaran|(?:mem)?beli|pembelian|(?:ber)?langganan|donasi)\b|[$€£¥₹]\s?\d|\b(?:rp|idr|usd|eur)\.?\s?\d|\d\s?(?:usd|eur|idr)\b/i;

// Only a card muse shows in the open chat itself: the approvals panel lists other
// chats too, and a card that names another source belongs to that source.
function inTrustedThread(aam, card) {
  syncThread();
  const id = card.approvalId;
  if (!thread || !id || Date.now() - threadSince < THREAD_SETTLE_MS) return false;
  const inChat = [...document.querySelectorAll('[data-maa-approval-id]')]
    .some(e => e.getAttribute('data-maa-approval-id') === id
      && e.closest('[data-hatch-approval-surface]')?.getAttribute('data-hatch-approval-surface') === 'chat'
      && !e.closest('[data-hatch-approval-surface="panel"], [data-hatch-background-approval-surface="true"]'));
  if (!inChat) return false;
  if (threadOfCard.get(id) !== thread || !threadTrusted(thread)) return false;
  if (card.unclearSource || (card.chat && !isOwnName(aam, card.chat))) return false;
  if (aam.isPurchase(card) || aam.isPurchase({ title: card.title }) || PAY_RE.test(card.title)) return false;
  // As upstream: an action muse's data cannot vouch for may be a checkout.
  return card.purchase === false;
}

// ---- one press, one approval ----

// Upstream names a card by site or permission type plus chat, so two payments in one
// chat share a key. These keep apart which approval was shown and which was allowed.
const MAX_READS = 500;
const latestRead = new Map(); // key -> newest read of any card with that key
const readsById = new Map(); // approval id -> newest read of that approval
const shown = new Map(); // key -> the read last shown to the user
const onceFor = new Map(); // key -> the read a "just this once" was given for

function remember(map, key, value) {
  map.delete(key);
  map.set(key, value);
  if (map.size > MAX_READS) map.delete(map.keys().next().value);
}

// The approval id decides. Without one only the title is left, and two payments can
// share a title while differing in amount, so a purchase is then never approved here:
// the user has to press the button in muse.
function sameCard(aam, allowed, card) {
  if (!allowed) return false;
  if (allowed.approvalId && card.approvalId) return allowed.approvalId === card.approvalId;
  return !aam.isPurchase(allowed) && !aam.isPurchase(card) && allowed.title === card.title;
}

// Copies of CHAT_RES and QUOTED_RE, which vendor/shared.js keeps private. The test
// fails when the two lists differ.
const SOURCE_RES = [
  /此任務來自([^。]*)。/, /此任务来自([^。]*)。/, /這是針對排定的([^。]*)任務。/, /这是预定任务([^。]*)。/,
  /this task (?:is |comes |came )?from ([^.]*)\./i, /this is for the scheduled task ([^.]*)\./i,
  /このタスクは([^。]*)から/, /このタスクは([^。]*)のため/, /これは([^。]*)という予定/,
  /(?:予定|スケジュール)されたタスク[「『“"]([^」』”"]+)[」』”"]/,
];
const SOURCE_QUOTED_RE = /[「『“"]([^」』”"]+)[」』”"]/;

// Upstream takes the first source phrase anywhere in the card, and the card also holds
// text other people wrote: a mail saying "This task is from Work." would borrow the
// trust given to that chat. Two names mean the source is not known. The lookahead
// also finds a phrase that starts inside another one's match.
function sourceNames(body) {
  const nameAt = new Map(); // start -> name; the first pattern wins, as upstream
  for (const re of SOURCE_RES) {
    for (const m of body.matchAll(new RegExp('(?=' + re.source + ')', re.flags + 'g'))) {
      if (!nameAt.has(m.index)) nameAt.set(m.index, (m[1].match(SOURCE_QUOTED_RE)?.[1] ?? m[1]).trim());
    }
  }
  return new Set(nameAt.values());
}

// Phrases that announce a source even where no name can be read from them.
const LOOSE_SOURCE_RE = /\bthis task\b.{0,12}\bfrom\b|\bscheduled task\b|\btugas (?:ini|terjadwal)\b/i;

// Without muse's data, a label upstream does not know can pass for "Allow once".
const ALWAYS_WORD_RE = /\b(?:always|selalu|siempre|sempre|toujours|immer)\b/i;

// Wraps the two upstream decisions before content.js can use them. content.js asks
// both again on fresh data right before it clicks.
function harden(aam, guard) {
  const { parseCard, isPurchase, clickTarget } = aam;
  const { canAutoApprove } = guard;
  aam.parseCard = (body, heading, policy, site) => {
    const card = parseCard(body, heading, policy, site);
    // No chat: neither a trusted chat nor a rule limited to a chat matches.
    const source = aam.cleanText(body);
    const names = sourceNames(source);
    if (names.size > 1) card.chat = '';
    if (!card.chat && (names.size || LOOSE_SOURCE_RE.test(source))) card.unclearSource = true;
    // A mail titled "... visit example.com" is not a request to open that site, and
    // reading it as one would skip the separate switch for actions.
    if (!card.host || !/^connector\.(?!browser\.)/.test(policy || '')) return card;
    return { ...card, host: '', action: card.title, policy };
  };
  // Without muse's data only the wording is left to tell a purchase, and upstream skips
  // the wording for a card that names a site ("Open checkout on shop.example").
  aam.isPurchase = card => isPurchase(card) || (card.purchase == null && isPurchase({ title: card.title }));
  // Upstream falls back to "Always allow" when a card has no other button.
  aam.clickTarget = (buttons, preferAlways) => {
    if (!threadTrusted(openThread())) return clickTarget(buttons, preferAlways);
    const once = buttons?.once;
    if (!once || (!buttons.data && ALWAYS_WORD_RE.test(`${once.getAttribute('aria-label') ?? ''} ${once.textContent}`))) return null;
    return once;
  };
  guard.canAutoApprove = (settings, card, onceOnly) => {
    const key = aam.cardKey(card);
    remember(latestRead, key, card);
    if (card.approvalId) remember(readsById, card.approvalId, card);
    const once = onceOnly && sameCard(aam, onceFor.get(key), card);
    // Upstream's "all" mode takes uploads to any site along with websites. Sending a
    // file out is an action like posting is, so it needs the same separate switch.
    const looseUpload = settings.mode === 'all' && !settings.includeActions && !card.host && card.site;
    // Asked first, so that every card is tied to the chat it was seen in.
    const byThread = inTrustedThread(aam, card);
    return byThread || canAutoApprove(looseUpload ? { ...settings, mode: 'trusted' } : settings, card, once);
  };
}

// The upstream report names each approved site and chat on the console. Here that
// is the page's own console, which page scripts can record.
const quietConsole = Object.freeze({ info() {}, warn() {}, error() {}, log() {} });

let started = false;
let core = null;

function start() {
  // May have been turned off again while the document was loading.
  if (started || !syncState.enabled) return;
  started = true;
  try {
    // Never run the scripts without the checks above.
    if (loadCore.length !== 3) throw new Error('loader and shim do not match');
    core = loadCore(chrome, quietConsole, harden);
    loadBridge(quietConsole);
    setInterval(syncThread, 500);
    window.addEventListener('popstate', syncThread);
    // Fires during pushState; engines without it are left to the timer.
    window.navigation?.addEventListener('currententrychange', onNavigate);
  } catch (error) {
    core = null;
    warn('could not start', error);
  }
}

function startWhenReady() {
  if (started) return;
  if (document.readyState !== 'loading') start();
  else document.addEventListener('DOMContentLoaded', start, { once: true });
}

// ---- hook ----

const onPage = id => [...document.querySelectorAll('[data-maa-approval-id]')].some(e => e.getAttribute('data-maa-approval-id') === id);

// The script reports the waiting list only when its keys change. When another card
// with the same key took over, or two wait at once, the reported title and approval
// id can belong to different cards, so both come from one read here.
function currentRead(item) {
  const reported = item.approvalId && onPage(item.approvalId) && readsById.get(item.approvalId);
  return reported || latestRead.get(item.key) || item;
}

function pendingView(reported, forUser) {
  const card = currentRead(reported);
  if (forUser) remember(shown, reported.key, card);
  const item = { ...reported, title: card.title, action: card.action };
  return {
    key: item.key,
    host: text(item.host, 253),
    chat: text(item.chat, 200),
    title: text(item.title, 120),
    action: text(item.action, 120),
    policy: text(item.policy, 200),
    site: text(item.site, 253),
    purchase: core.isPurchase(reported) || core.isPurchase(card),
  };
}

function logView(entry) {
  return {
    ts: count(entry.ts),
    host: text(entry.host, 253),
    chat: text(entry.chat, 200),
    title: text(entry.title, 120),
    action: text(entry.action, 120),
    site: text(entry.site, 253),
    result: text(entry.result, 20),
    kind: text(entry.kind, 20),
  };
}

// forUser: the answer goes to the dialog. The status radar also asks, and what it reads
// must not count as seen: "just this once" is bound to the card the user was shown.
function status(forUser) {
  try {
    const state = local();
    return stringify({
      // The scripts are loaded; stays true while switched off.
      ready: !!core,
      approvals: count(state.approvals),
      // Off: the script's own empty report only follows with its next scan.
      pending: core && syncState.enabled ? pendingItems.slice(0, MAX_PENDING).map(item => pendingView(item, forUser === true)) : [],
      log: list(state.log).slice(0, MAX_LOG).map(logView),
      chats: strings(state.museChats).slice(0, MAX_CHATS).map(name => text(name, 200)),
      thread: openThread() ? { thread: openThread(), name: text(document.title, 200) } : null,
    });
  } catch {
    return NO_STATUS;
  }
}

function apply(settings) {
  try {
    const next = normalize(settings);
    wantAlways = next.preferAlways;
    const open = openThread();
    next.preferAlways = alwaysAllowed(!!open && next.threads.some(r => r.on && r.thread === open));
    if (!next.enabled) write(local(), 'local', { allowOnce: [] });
    write(syncState, 'sync', next);
    if (next.enabled) startWhenReady();
  } catch (error) {
    warn('could not apply settings', error);
  }
}

// Only for a card that is waiting right now: a key kept for a card that is already
// gone would approve the next one like it without anyone looking.
function once(key) {
  try {
    const item = core && syncState.enabled && pendingItems.find(i => i.key === key);
    if (!item) return false;
    // What the user saw, even if another card with this key has taken its place since.
    const card = shown.get(key) || currentRead(item);
    if (!sameCard(core, card, card)) return false;
    const press = { ...card };
    onceFor.set(key, press);
    const waiting = strings(local().allowOnce);
    if (!waiting.includes(key)) write(local(), 'local', { allowOnce: [...waiting, key] });
    setTimeout(() => {
      // Pressed again since: that press has its own timer.
      if (onceFor.get(key) !== press) return;
      onceFor.delete(key);
      const left = strings(local().allowOnce);
      if (left.includes(key)) write(local(), 'local', { allowOnce: left.filter(k => k !== key) });
    }, ONCE_TTL_MS);
    return true;
  } catch (error) {
    warn('could not allow once', error);
    return false;
  }
}

// Non-enumerable, non-writable and non-configurable by default.
Object.defineProperty(window, HOOK, { value: Object.freeze({ apply, once, status }) });

// Back/forward cache revives a page with the settings it had when it was left. It
// waits switched off until the app pushes the current ones after the load.
window.addEventListener('pagehide', () => apply(null));
