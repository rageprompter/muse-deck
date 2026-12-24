// Offline tests for the native Auto approve port: the vendored upstream
// scripts plus src-tauri/src/autoapprove/shim.js, assembled the way
// autoapprove.rs does and run in node:vm against a small fake DOM.
// They prove the wiring and the safety limits, not live muse.ai pages.
// Run: node tests/auto-approve.test.mjs
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import vm from "node:vm";

const DIR = new URL("../src-tauri/src/autoapprove/", import.meta.url);
// A Windows checkout may rewrite line endings; the content is what counts.
const read = (name) =>
  readFileSync(fileURLToPath(new URL(name, DIR)), "utf8").replaceAll("\r\n", "\n");

let passed = 0;
const ok = (label) => console.log(`PASS ${++passed} ${label}`);

// ---- Vendored files are the reviewed upstream copies ----

// Upstream 1.6.0, commit 41a1469b5625134ae1b0ae7fe02432f909ec6aae.
const VENDOR_SHA256 = {
  "shared.js": "9680d604d03ca0dc096d2e1833dd1ecfa5bab70b57e6c2f9d0e7ba16b4dcdc27",
  "guard.js": "79f0c33ebc267844fa9f0156ecf485d71c77c081fc91093764c9ecf23b11c11c",
  "content.js": "f01f581ae9d850aa81d16f5b1a475b43e25cc2c2f89e5ae49624ea6926c2c063",
  "bridge.js": "c4aab06cc29a1fe6ea169d0290c84b7ca6d2ed7674f00bd4e3a7d978dd1758fb",
  LICENSE: "2d70e5afa55746d93f473a0139cd4df5c17254ad66aa2dcaecae1572e512f0ec",
};
for (const [name, want] of Object.entries(VENDOR_SHA256)) {
  const got = createHash("sha256").update(read(`vendor/${name}`)).digest("hex");
  assert.equal(got, want, `vendor/${name} differs from the pinned upstream copy`);
}
ok("vendored files match the pinned SHA-256 hashes");

// ---- Script assembly ----

// The part list is read out of init_script() itself, so this runs the
// script the app ships and cannot drift from it.
const rust = read("../autoapprove.rs");
const sources = Object.fromEntries(
  [...rust.matchAll(/const (\w+): &str = include_str!\("autoapprove\/([^"]+)"\);/g)]
    .map(([, name, file]) => [name, read(file)]),
);
const partList = rust.match(/pub fn init_script\(allow_loopback: bool\) -> String \{\s*\[([\s\S]*?)\n\s*\]\s*\.join\("\\n"\)/)?.[1];
assert.ok(partList, "init_script() changed shape: update the extraction here");
const LITERAL = /"(?:[^"\\]|\\.)*"/.source;
const PART = new RegExp(`(?:&format!\\((${LITERAL})\\)|(${LITERAL})|([A-Z_]+))\\s*(?:,|$)`, "g");
assert.equal(partList.replace(PART, "").trim(), "", "init_script() has a part this test cannot read");
const parts = [...partList.matchAll(PART)];
const initScript = (allowLoopback = false) =>
  parts
    .map(([, format, literal, name]) => {
      if (format) return JSON.parse(format).replace("{allow_loopback}", String(allowLoopback));
      if (literal) return JSON.parse(literal);
      assert.ok(sources[name], `unknown part ${name}`);
      return sources[name];
    })
    .join("\n");
for (const name of ["shared.js", "guard.js", "content.js", "bridge.js"])
  assert.ok(initScript().includes(read(`vendor/${name}`)), `${name} missing from init_script()`);
assert.ok(initScript().includes(read("shim.js")));
ok("init script assembled from autoapprove.rs contains every source");

// ---- Fake DOM: only what the scripts use, no jsdom ----

function parseCompound(sel) {
  const parts = [];
  let i = 0;
  const tag = sel.match(/^[a-z]+/i);
  if (tag) {
    parts.push((el) => el.tag === tag[0].toLowerCase());
    i = tag[0].length;
  }
  while (i < sel.length) {
    if (sel[i] === "[") {
      const end = sel.indexOf("]", i);
      const [, name, value] = sel.slice(i + 1, end).match(/^([\w-]+)(?:="([^"]*)")?$/);
      parts.push((el) => (value === undefined ? el.attrs.has(name) : el.attrs.get(name) === value));
      i = end + 1;
    } else if (sel.startsWith(":not(", i)) {
      const end = sel.indexOf(")", i);
      const inner = parseCompound(sel.slice(i + 5, end));
      parts.push((el) => !inner(el));
      i = end + 1;
    } else throw new Error(`unsupported selector ${sel}`);
  }
  return (el) => parts.every((p) => p(el));
}

function matches(el, selector) {
  return selector.split(",").some((sel) => {
    const chain = sel.trim().split(/\s+/).map(parseCompound);
    if (!chain.at(-1)(el)) return false;
    let k = chain.length - 2;
    for (let p = el.parentElement; p && k >= 0; p = p.parentElement) if (chain[k](p)) k--;
    return k < 0;
  });
}

class El {
  constructor(tag, attrs = {}, children = [], text = "") {
    this.tag = tag;
    this.attrs = new Map(Object.entries(attrs));
    this.children = [];
    this.text = text;
    this.parentElement = null;
    this.clicks = 0;
    for (const c of children) this.append(c);
  }
  append(c) {
    c.parentElement = this;
    this.children.push(c);
    return c;
  }
  remove() {
    this.parentElement.children = this.parentElement.children.filter((c) => c !== this);
    this.parentElement = null;
  }
  getAttribute(n) { return this.attrs.get(n) ?? null; }
  setAttribute(n, v) { this.attrs.set(n, String(v)); }
  removeAttribute(n) { this.attrs.delete(n); }
  hasAttribute(n) { return this.attrs.has(n); }
  matches(sel) { return matches(this, sel); }
  closest(sel) {
    for (let e = this; e; e = e.parentElement) if (e.matches(sel)) return e;
    return null;
  }
  descendants() { return this.children.flatMap((c) => [c, ...c.descendants()]); }
  querySelectorAll(sel) { return this.descendants().filter((e) => e.matches(sel)); }
  querySelector(sel) { return this.querySelectorAll(sel)[0] ?? null; }
  contains(other) {
    for (let e = other; e; e = e.parentElement) if (e === this) return true;
    return false;
  }
  get isConnected() {
    let e = this;
    while (e.parentElement) e = e.parentElement;
    return e.tag === "html";
  }
  get childNodes() { return this.children; }
  get innerText() {
    return [this.text, ...this.children.map((c) => c.innerText)].filter(Boolean).join(" ");
  }
  get textContent() { return this.innerText; }
  get disabled() { return this.attrs.has("disabled"); }
  getClientRects() { return [{}]; }
  click() { this.clicks++; }
  // Capture listeners on the document run synchronously, as in a browser.
  dispatchEvent(e) {
    e.target = this;
    this.ownerDocument?.fire(e);
    for (let p = this; p; p = p.parentElement) if (p.root) p.root.fire(e);
    return true;
  }
}

const flush = () => new Promise((resolve) => setImmediate(resolve));

/** One page load. Pass the same `disk` again to simulate a reload. */
function makePage({
  href = "https://muse.ai/chat/1",
  subframe = false,
  readyState = "complete",
  disk = new Map(),
  allowLoopback = false,
} = {}) {
  let now = 1_800_000_000_000;
  let nextTimer = 1;
  const timers = new Map();
  const listeners = new Map();
  const counts = { observers: 0, storage: 0 };
  const body = new El("body");
  const html = new El("html", {}, [body]);
  const on = (type, fn) => listeners.set(type, [...(listeners.get(type) ?? []), fn]);
  const off = (type, fn) =>
    listeners.set(type, (listeners.get(type) ?? []).filter((f) => f !== fn));
  const fire = (e) => {
    for (const fn of [...(listeners.get(e.type) ?? [])]) fn(e);
    return true;
  };
  html.root = { fire };
  const document = {
    documentElement: html,
    body,
    readyState,
    addEventListener: on,
    removeEventListener: off,
    dispatchEvent: fire,
    querySelectorAll: (sel) => html.querySelectorAll(sel),
    querySelector: (sel) => html.querySelector(sel),
    getElementById: (id) => html.descendants().find((e) => e.getAttribute("id") === id) ?? null,
  };
  const url = new URL(href);
  class PageEvent {
    constructor(type, init = {}) {
      Object.assign(this, init);
      this.type = type;
    }
  }
  const timer = (every) => (fn, ms = 0) => {
    timers.set(nextTimer, { fn, at: now + ms, every: every ? Math.max(ms, 1) : 0 });
    return nextTimer++;
  };
  const cancel = (id) => void timers.delete(id);
  const localStorage = {
    getItem: (k) => disk.get(String(k)) ?? null,
    setItem: (k, v) => void disk.set(String(k), String(v)),
    removeItem: (k) => void disk.delete(String(k)),
  };
  const ctx = vm.createContext({
    document,
    URL,
    Element: El,
    CustomEvent: PageEvent,
    KeyboardEvent: PageEvent,
    PointerEvent: PageEvent,
    console: { info() {}, warn() {}, error() {}, log() {} },
    location: {
      href: url.href, origin: url.origin, protocol: url.protocol,
      host: url.host, hostname: url.hostname, pathname: url.pathname,
    },
    addEventListener: on,
    removeEventListener: off,
    MutationObserver: class {
      constructor() { counts.observers++; }
      observe() {}
      disconnect() {}
    },
    setTimeout: timer(false),
    setInterval: timer(true),
    clearTimeout: cancel,
    clearInterval: cancel,
    __now: () => now,
    __storage: () => (counts.storage++, localStorage),
    __foreignTop: subframe ? {} : null,
  });
  vm.runInContext(
    `globalThis.window = globalThis.self = globalThis;
     globalThis.top = globalThis.parent = __foreignTop || globalThis;
     Date.now = __now;
     Object.defineProperty(globalThis, "localStorage", { get: __storage, configurable: true });`,
    ctx,
  );
  vm.runInContext(initScript(allowLoopback), ctx, { filename: "auto-approve-init.js" });

  const hook = () => ctx.__museDeckApprove;
  return {
    ctx, body, counts, disk, timers, listeners, hook,
    // In-page navigation, as muse does between chats.
    go: (path) => void (ctx.location.pathname = path),
    ready() {
      document.readyState = "interactive";
      fire(new PageEvent("DOMContentLoaded"));
    },
    // Same path as production: settings arrive as evaluated source text.
    apply: (settings) =>
      vm.runInContext(
        `window.__museDeckApprove && window.__museDeckApprove.apply(${JSON.stringify(settings)})`, ctx),
    once: (key) => hook().once(key),
    status: () => JSON.parse(hook().status(true)), // as STATUS_SCRIPT asks
    radarStatus: () => JSON.parse(hook().status()),
    async tick(ms) {
      const end = now + ms;
      await flush();
      for (;;) {
        const due = [...timers].filter(([, t]) => t.at <= end).sort((a, b) => a[1].at - b[1].at)[0];
        if (!due) break;
        const [id, t] = due;
        now = Math.max(now, t.at);
        if (t.every) t.at = now + t.every;
        else timers.delete(id);
        t.fn();
        await flush();
      }
      now = end;
    },
  };
}

// The React shape bridge.js walks: root -> component holding the approval
// -> the card's own node -> each button's node.
function attachApproval(card, approval) {
  const root = { memoizedProps: {}, stateNode: {} };
  root.stateNode.current = root;
  const component = { memoizedProps: { approval }, return: root };
  root.child = component;
  const host = { memoizedProps: {}, return: component };
  component.child = host;
  card.__reactFiber$test = host;
  let prev = null;
  for (const button of card.querySelectorAll("button")) {
    const fiber = { memoizedProps: {}, return: host };
    if (prev) prev.sibling = fiber;
    else host.child = fiber;
    button.__reactFiber$test = prev = fiber;
  }
}

/** An approval card as muse renders it; `approval` is its React-side data. */
function addCard(page, title, { chat = "Trip", approval = null, body = `This task is from ${chat}.` } = {}) {
  const allow = new El("button", {}, [], "Allow once");
  const card = new El(
    "div",
    {
      "data-testid": "hatch-inline-approval-card",
      "data-hatch-approval-surface": "chat",
    },
    [
      new El("p", {}, [], `${title}? ${body}`),
      new El("div", {}, [allow, new El("button", {}, [], "Deny")]),
    ],
  );
  page.body.append(card);
  if (approval) attachApproval(card, approval);
  return { card, allow };
}

const SETTINGS = {
  enabled: true, mode: "trusted", preferAlways: true, openBackground: true,
  includeActions: false, sites: [], actions: [], chats: [],
};
const site = (host, extra = {}) => ({ id: host, host, sub: false, chats: [], on: true, ...extra });
const EVERYTHING = { ...SETTINGS, mode: "all", includeActions: true };
const LONG = 20_000; // several scan rounds, and past every retry delay

// ---- Where it may exist at all ----

for (const href of [
  "https://example.com/", "https://muse.ai.evil.example/", "https://notmuse.ai/",
  "http://muse.ai/", "https://accounts.google.com/", "http://127.0.0.1:8080/",
]) {
  const page = makePage({ href });
  assert.equal(page.hook(), undefined, `${href} must not get the hook`);
  page.apply(EVERYTHING);
  const { allow } = addCard(page, "Access example.com");
  await page.tick(LONG);
  assert.equal(allow.clicks, 0, href);
  assert.equal(page.counts.storage, 0, `${href} storage must not be touched`);
  assert.equal(page.counts.observers + page.timers.size + page.listeners.size, 0, href);
}
ok("other hosts and plain http: no hook, no storage access, no clicks");

{
  const page = makePage({ subframe: true });
  assert.equal(page.hook(), undefined);
  page.apply(EVERYTHING);
  await page.tick(LONG);
  assert.equal(page.counts.storage + page.counts.observers + page.timers.size, 0);
  ok("subframes on muse.ai get nothing");
}

for (const [href, allowLoopback] of [
  ["https://muse.ai/", false], ["https://app.muse.ai/x", false], ["http://127.0.0.1:8080/", true],
]) {
  assert.ok(makePage({ href, allowLoopback }).hook(), href);
}
ok("muse.ai, its subdomains, and loopback smoke runs get the hook");

{
  const page = makePage();
  const d = Object.getOwnPropertyDescriptor(page.ctx, "__museDeckApprove");
  assert.equal(d.enumerable, false);
  assert.equal(d.writable, false);
  assert.ok(Object.isFrozen(page.hook()));
  assert.equal(page.ctx.chrome, undefined, "the fake chrome API must not leak to the page");
  ok("hook is hidden and frozen; no window.chrome is planted");
}

// ---- Off by default ----

{
  const page = makePage();
  const { card, allow } = addCard(page, "Access example.com");
  await page.tick(LONG);
  page.apply({ ...EVERYTHING, enabled: false });
  await page.tick(LONG);
  assert.equal(allow.clicks, 0);
  assert.equal(page.counts.observers, 0, "vendored scripts must not have started");
  assert.equal(page.timers.size, 0);
  assert.equal(card.attrs.size, 2, "the page is left unmarked");
  assert.equal(page.status().ready, false);
  ok("nothing runs before the account is enabled");
}

{
  const page = makePage({ readyState: "loading" });
  const { allow } = addCard(page, "Access example.com");
  page.apply({ ...SETTINGS, sites: [site("example.com")] });
  await page.tick(LONG);
  assert.equal(allow.clicks, 0);
  assert.equal(page.counts.observers, 0);
  page.ready();
  await page.tick(3000);
  assert.equal(allow.clicks, 1);

  const undone = makePage({ readyState: "loading" });
  undone.apply(EVERYTHING);
  undone.apply({ ...EVERYTHING, enabled: false });
  undone.ready();
  await undone.tick(LONG);
  assert.equal(undone.counts.observers, 0, "turned off again while loading");
  ok("enabling before the DOM is ready waits for it");
}

// ---- Trusted, untrusted, status ----

{
  const page = makePage();
  const trusted = addCard(page, "Access example.com");
  const other = addCard(page, "Access evil.example");
  page.apply({ ...SETTINGS, sites: [site("example.com")] });
  await page.tick(3000);
  assert.equal(trusted.allow.clicks, 1);
  assert.equal(trusted.card.querySelectorAll("button")[1].clicks, 0, "never clicks Deny");
  trusted.card.remove();
  await page.tick(3000);
  assert.equal(other.allow.clicks, 0);
  const status = page.status();
  assert.equal(status.ready, true);
  assert.equal(status.approvals, 1);
  assert.deepEqual(
    status.pending.map(({ key, host, chat, purchase }) => ({ key, host, chat, purchase })),
    [{ key: "evil.example|Trip", host: "evil.example", chat: "Trip", purchase: false }],
  );
  const allowed = status.log.filter((e) => e.result === "allowed");
  assert.equal(allowed.length, 1);
  assert.equal(allowed[0].host, "example.com");
  assert.equal(allowed[0].kind, "once");
  assert.ok(allowed[0].ts > 0);
  ok("trusted site is clicked once; untrusted one waits in status()");
}

{
  const page = makePage();
  const inChat = addCard(page, "Access example.com", { chat: "Work" });
  const elsewhere = addCard(page, "Access example.com", { chat: "Trip" });
  const off = addCard(page, "Access off.example", { chat: "Work" });
  const sub = addCard(page, "Access api.example.com", { chat: "Work" });
  page.apply({
    ...SETTINGS,
    sites: [site("example.com", { chats: ["Work"] }), site("off.example", { on: false })],
  });
  await page.tick(3000);
  assert.deepEqual([inChat, elsewhere, off, sub].map((c) => c.allow.clicks), [1, 0, 0, 0]);
  ok("chat scope, switched-off rules and subdomains are respected");
}

// ---- Just this once ----

{
  const disk = new Map();
  const key = "evil.example|Trip";
  const page = makePage({ disk });
  const first = addCard(page, "Access evil.example");
  page.apply(SETTINGS);
  await page.tick(3000);
  assert.equal(first.allow.clicks, 0);
  page.once(key);
  assert.ok(![...disk.values()].join().includes("allowOnce"), "pending once must not reach disk");
  await page.tick(LONG);
  assert.equal(first.allow.clicks, 1, "exactly one click even while the card lingers");
  first.card.remove();
  await page.tick(3000);
  const again = addCard(page, "Access evil.example");
  await page.tick(LONG);
  assert.equal(again.allow.clicks, 0);
  assert.equal(page.status().pending[0].key, key);
  ok("just this once approves one card and is then spent");

  // Granted for a card that is gone, then the page reloads.
  again.card.remove();
  assert.equal(page.once(key), true);
  await page.tick(1000);
  const reloaded = makePage({ disk });
  const later = addCard(reloaded, "Access evil.example");
  reloaded.apply(SETTINGS);
  await reloaded.tick(LONG);
  assert.equal(later.allow.clicks, 0);
  assert.equal(reloaded.status().approvals, 1, "history does survive the reload");
  ok("an unspent once is dropped on reload while history is kept");

  // Even a value planted in page storage is not honoured.
  const planted = makePage({
    disk: new Map([["__museDeckApprove", JSON.stringify({ allowOnce: [key] })]]),
  });
  const card = addCard(planted, "Access evil.example");
  planted.apply(SETTINGS);
  await planted.tick(LONG);
  assert.equal(card.allow.clicks, 0);
  ok("allowOnce found in page storage is ignored");
}

{
  const key = "evil.example|Trip";
  const page = makePage();
  const { card } = addCard(page, "Access evil.example");
  page.apply(SETTINGS);
  await page.tick(3000);
  assert.equal(page.once("other.example|Trip"), false, "not waiting");
  card.remove();
  assert.equal(page.once(key), true); // the list has not caught up yet
  await page.tick(61_000);
  const late = addCard(page, "Access evil.example");
  await page.tick(LONG);
  assert.equal(late.allow.clicks, 0);
  ok("just this once needs a waiting card and expires after a minute");
}

// Two approvals that upstream gives the same key: same permission type, same chat.
const payment = (id) => ({
  approvalId: id, policySubject: "connector.shop.run", browserCheckoutApproval: {},
});

{
  // The allowed card goes away and another payment takes its place.
  const page = makePage();
  const small = addCard(page, "Pay 10 USD to Shop", { approval: payment("p-1") });
  page.apply(SETTINGS);
  await page.tick(3000);
  assert.equal(page.once(page.status().pending[0].key), true);
  small.card.remove();
  await page.tick(8000);
  const big = addCard(page, "Pay 999 USD to Shop", { approval: payment("p-2") });
  await page.tick(LONG);
  assert.equal(small.allow.clicks + big.allow.clicks, 0);

  // Pressing again, now for the card that is listed, binds to that one.
  const [item] = page.status().pending;
  assert.equal(item.title, "Pay 999 USD to Shop");
  assert.equal(page.once(item.key), true);
  await page.tick(3000);
  assert.equal(big.allow.clicks, 1);
  ok("just this once covers only the approval it was given for");
}

{
  // Swapped between two scans: the script itself never reports a change.
  const page = makePage();
  const small = addCard(page, "Pay 10 USD to Shop", { approval: payment("p-1") });
  page.apply(SETTINGS);
  await page.tick(3000);
  const [before] = page.status().pending;
  assert.equal(before.title, "Pay 10 USD to Shop");
  small.card.remove();
  const big = addCard(page, "Pay 999 USD to Shop", { approval: payment("p-2") });
  assert.equal(page.once(before.key), true); // the user still saw the first one
  await page.tick(LONG);
  assert.equal(big.allow.clicks, 0);
  const [after] = page.status().pending;
  assert.equal(after.key, before.key);
  assert.equal(after.title, "Pay 999 USD to Shop");
  assert.equal(page.once(after.key), true);
  await page.tick(3000);
  assert.equal(big.allow.clicks, 1);
  ok("status() shows the card that is waiting now, not the first one with its key");
}

{
  // The status radar asks too, but nobody sees its answer.
  const page = makePage();
  const small = addCard(page, "Pay 10 USD to Shop", { approval: payment("p-1") });
  page.apply(SETTINGS);
  await page.tick(3000);
  const [seen] = page.status().pending;
  small.card.remove();
  const big = addCard(page, "Pay 999 USD to Shop", { approval: payment("p-2") });
  await page.tick(3000);
  assert.equal(page.radarStatus().pending[0].title, "Pay 999 USD to Shop");
  page.once(seen.key);
  await page.tick(LONG);
  assert.equal(big.allow.clicks, 0);
  ok("a radar read does not count as shown to the user");
}

{
  // Both on the page at once: whichever title is listed is the one that is clicked.
  const page = makePage();
  const cards = [["Pay 10 USD to Shop", "p-1"], ["Pay 999 USD to Shop", "p-2"]]
    .map(([title, id]) => ({ title, ...addCard(page, title, { approval: payment(id) }) }));
  page.apply(SETTINGS);
  await page.tick(3000);
  const [item, ...rest] = page.status().pending;
  assert.equal(rest.length, 0);
  page.once(item.key);
  await page.tick(3000);
  assert.deepEqual(cards.filter((c) => c.allow.clicks).map((c) => c.title), [item.title]);
  ok("of two waiting payments with one key, the listed one is approved");
}

{
  // No approval id: a purchase cannot be told from the next one, other cards can by title.
  const page = makePage();
  const buy = addCard(page, "Place order for shoes");
  const visit = addCard(page, "Access evil.example");
  page.apply(SETTINGS);
  await page.tick(3000);
  const keys = Object.fromEntries(page.status().pending.map((i) => [i.title, i.key]));
  assert.equal(page.once(keys["Place order for shoes"]), false);
  assert.equal(page.once(keys["Access evil.example"]), true);
  await page.tick(3000);
  assert.deepEqual([buy.allow.clicks, visit.allow.clicks], [0, 1]);
  ok("a purchase without an approval id is left to muse's own button");
}

// ---- Everything in the open chat ----

const CHAT_A = "4eac091d-1341-4b61-bf57-a3ee34d5cb80";
const CHAT_B = "9f4dc6bd-73b3-4a40-a9ba-2970f13f8c66";
const inA = { ...SETTINGS, threads: [{ id: "t", thread: CHAT_A, name: "A", on: true }] };
const threadPage = (id) => makePage({ href: `https://muse.ai/thread/${id}` });
const web = (id) => ({ approvalId: id, policySubject: "connector.browser.page.open" });
const plain = { body: "" }; // a card in its own chat names no source

{
  const page = threadPage(CHAT_A);
  page.apply(inA);
  const site1 = addCard(page, "Access one.example", { ...plain, approval: web("w-1") });
  await page.tick(LONG);
  assert.ok(site1.allow.clicks > 0); // it lingers here, so it is retried
  site1.card.remove();
  const mail = addCard(page, "Send the report", {
    ...plain, approval: { approvalId: "m-1", policySubject: "connector.gmail.users.messages.send" },
  });
  await page.tick(LONG);
  assert.ok(mail.allow.clicks > 0);
  mail.card.remove();
  assert.equal(page.status().thread.thread, CHAT_A);

  const held = [
    addCard(page, "Pay 10 USD to Shop", { ...plain, approval: payment("p-1") }),
    addCard(page, "Access two.example", { approval: web("w-2") }), // names chat "Trip"
    addCard(page, "Access three.example", plain), // no approval data
  ];
  const panel = addCard(page, "Access four.example", { ...plain, approval: web("w-4") });
  panel.card.setAttribute("data-hatch-approval-surface", "panel");
  await page.tick(LONG);
  assert.deepEqual([...held, panel].map((c) => c.allow.clicks), [0, 0, 0, 0]);
  ok("a trusted open chat approves its own cards, never purchases or other chats' cards");
}

{
  const page = threadPage(CHAT_B);
  page.apply(inA);
  const other = addCard(page, "Access one.example", { ...plain, approval: web("w-1") });
  await page.tick(LONG);
  assert.equal(other.allow.clicks, 0);
  // The address changes first; the old chat's card lingers for a while.
  page.go(`/thread/${CHAT_A}`);
  await page.tick(LONG);
  assert.equal(other.allow.clicks, 0, "a card of the previous chat stays with that chat");
  page.go("/");
  assert.equal(page.status().thread, null);
  const home = addCard(page, "Access five.example", { ...plain, approval: web("w-5") });
  await page.tick(LONG);
  assert.equal(home.allow.clicks, 0);
  ok("switching chats never carries trust over");
}

{
  // A card that appears right as the address changes may still be the old chat's.
  const page = threadPage(CHAT_B);
  page.apply(inA);
  await page.tick(LONG);
  page.go(`/thread/${CHAT_A}`);
  const late = addCard(page, "Access one.example", { ...plain, approval: web("w-1") });
  await page.tick(2500);
  assert.equal(late.allow.clicks, 0);
  late.card.remove();
  const mine = addCard(page, "Access two.example", { ...plain, approval: web("w-2") });
  await page.tick(5000);
  assert.ok(mine.allow.clicks > 0);
  ok("a chat has to settle before its trust applies");
}

{
  // Muse's "Always allow" would outlive the chat.
  const page = threadPage(CHAT_A);
  page.apply(inA);
  const { card, allow } = addCard(page, "Access one.example", { ...plain, approval: web("w-1") });
  const always = new El("button", {}, [], "Always allow");
  card.children[1].append(always);
  // Muse may also keep it in a menu, which must not even be opened.
  const other = addCard(page, "Access four.example", { ...plain, approval: web("w-4") });
  const menu = new El("button", { "aria-haspopup": "menu" }, [], "More options");
  let opened = 0;
  menu.dispatchEvent = () => void opened++;
  other.card.children[1].append(menu);
  await page.tick(LONG);
  assert.ok(allow.clicks > 0);
  assert.equal(always.clicks, 0);
  assert.ok(other.allow.clicks > 0);
  assert.equal(opened, 0);
  other.card.remove();

  const only = addCard(page, "Access two.example", { ...plain, approval: web("w-2") });
  only.allow.text = "Always allow";
  card.remove();
  await page.tick(LONG);
  assert.equal(only.allow.clicks, 0);
  page.apply({ ...inA, enabled: false });
  const off = addCard(page, "Access three.example", { ...plain, approval: web("w-3") });
  await page.tick(LONG);
  assert.equal(off.allow.clicks, 0);
  ok("chat trust uses allow once, and stops when switched off");
}

{
  // Wherever a card was first shown is where it belongs, however briefly.
  for (const [from, wait] of [["/", 60_000], [`/thread/${CHAT_B}`, 2500]]) {
    const page = makePage({ href: `https://muse.ai${from}` });
    page.apply(inA);
    const { allow } = addCard(page, "Access one.example", { ...plain, approval: web("w-1") });
    await page.tick(wait);
    page.go(`/thread/${CHAT_A}`);
    await page.tick(LONG);
    assert.equal(allow.clicks, 0, from);
  }
  const page = threadPage(CHAT_B);
  page.apply(inA);
  const busy = addCard(page, "Access one.example", { ...plain, approval: web("w-1") });
  busy.allow.text = "Working";
  await page.tick(LONG);
  page.go(`/thread/${CHAT_A}`);
  busy.allow.text = "Allow once";
  await page.tick(LONG);
  assert.equal(busy.allow.clicks, 0);

  // A visit shorter than the timer is caught by the navigation event.
  const quick = threadPage(CHAT_A);
  let navigated;
  quick.ctx.navigation = { addEventListener: (type, fn) => type === "currententrychange" && (navigated = fn) };
  quick.apply(inA);
  await quick.tick(LONG);
  quick.go(`/thread/${CHAT_B}`);
  navigated();
  const stray = addCard(quick, "Access one.example", { ...plain, approval: web("w-1") });
  // The fake DOM reports no mutations, so mark the card as the bridge would.
  stray.card.setAttribute("data-maa-approval-id", "w-1");
  await quick.tick(200);
  quick.go(`/thread/${CHAT_A}`);
  navigated();
  await quick.tick(LONG);
  assert.equal(stray.allow.clicks, 0);
  ok("a card first shown elsewhere never counts as this chat's");
}

{
  const clicks = async (title, { body = "", policy = "connector.browser.page.open", wrap, label } = {}) => {
    const page = threadPage(CHAT_A);
    page.ctx.document.title = "Trip - Muse";
    page.apply(inA);
    const { card, allow } = addCard(page, title, { body, approval: { approvalId: "x-1", policySubject: policy } });
    if (label) allow.text = label;
    if (wrap) {
      card.remove();
      page.body.append(new El("div", wrap, [card]));
    }
    await page.tick(LONG);
    return allow.clicks;
  };
  const web1 = "Access one.example";
  assert.ok(await clicks(web1));
  assert.ok(await clicks(web1, { body: "This task is from Trip." }), "names its own chat");
  for (const body of [
    "This task is from Work.", "This task is from .NET migration.", "This task is from Work",
    "This is for the scheduled task .env backup.", "This task is from Trip. This task is from Work.",
    "Tugas ini berasal dari Kerja.",
  ]) assert.equal(await clicks(web1, { body }), 0, body);
  assert.equal(await clicks(web1, { wrap: { "data-hatch-background-approval-surface": "true" } }), 0);
  assert.equal(await clicks(web1, { wrap: { "data-hatch-approval-surface": "panel" } }), 0);
  assert.equal(await clicks(web1, { label: "Selalu izinkan" }), 0);
  for (const title of [
    "Open checkout on shop.example", "Buy 2 tickets and open shop.example", "Pay 50 USD to Shop",
    "Submit payment of $50", "Bayar Rp50.000 ke Toko",
  ]) assert.equal(await clicks(title, { policy: "connector.browser.page.click" }), 0, title);
  ok("chat trust holds unclear sources, background cards and anything that reads like paying");
}

{
  const page = threadPage(CHAT_A);
  page.apply(SETTINGS);
  const { allow } = addCard(page, "Access one.example", { ...plain, approval: web("w-1") });
  await page.tick(LONG);
  assert.equal(allow.clicks, 0);
  page.apply(inA);
  await page.tick(1000);
  assert.ok(allow.clicks > 0);
  ok("trusting the chat answers a card that is already waiting");
}

// ---- Purchases and actions ----

{
  const page = makePage();
  const post = addCard(page, "Post the weekly update", {
    approval: { approvalId: "a-post", policySubject: "connector.x.post" },
  });
  page.apply({ ...SETTINGS, mode: "all" });
  await page.tick(LONG);
  assert.equal(post.allow.clicks, 0, "allow everything alone covers websites only");
  page.apply(EVERYTHING);
  await page.tick(3000);
  assert.equal(post.allow.clicks, 1);
  ok("actions need the separate include-actions switch");
}

for (const title of ["Open checkout on shop.example", "Visit shop.example to purchase shoes"]) {
  // No approval data: the wording must hold it even though it names a site.
  const page = makePage();
  const { allow } = addCard(page, title);
  page.apply({ ...EVERYTHING, sites: [site("shop.example")] });
  await page.tick(LONG);
  assert.equal(allow.clicks, 0, title);
  assert.equal(page.status().pending[0].purchase, true, title);
}
ok("without muse's data, purchase wording holds a website card too");

{
  const page = makePage();
  const upload = addCard(page, "Allow Ren to use Browser to upload this file", {
    approval: {
      approvalId: "a-up", policySubject: "connector.browser.page.upload",
      host: "browser", payloadPreview: "Destination: https://evil.example",
    },
  });
  page.apply({ ...SETTINGS, mode: "all" });
  await page.tick(LONG);
  assert.equal(upload.allow.clicks, 0);
  assert.equal(page.status().pending[0].site, "evil.example");
  page.apply(EVERYTHING);
  await page.tick(3000);
  assert.equal(upload.allow.clicks, 1);
  ok("allow everything leaves uploads to the include-actions switch");
}

{
  const title = "Send message visit example.com";
  const page = makePage();
  const mail = addCard(page, title, {
    approval: { approvalId: "a-mail", policySubject: "connector.gmail.users.messages.send" },
  });
  const web = addCard(page, "Access example.com", {
    approval: { approvalId: "a-web", policySubject: "connector.browser.page.open" },
  });
  page.apply({ ...SETTINGS, mode: "all", sites: [site("example.com")] });
  await page.tick(3000);
  assert.equal(mail.allow.clicks, 0);
  assert.equal(web.allow.clicks, 1);
  const [item] = page.status().pending;
  assert.deepEqual([item.host, item.action, item.policy],
    ["", title, "connector.gmail.users.messages.send"]);
  ok("a connector action naming a website is still an action");
}

for (const [name, title, approval] of [
  ["wording", "Place order for a phone case",
    { approvalId: "a-1", policySubject: "connector.shop.run" }],
  ["muse data behind neutral wording", "Continue with the shop",
    { approvalId: "a-2", policySubject: "connector.shop.run", browserCheckoutApproval: {} }],
  ["website card with checkout data", "Access shop.example",
    { approvalId: "a-3", serverPresentation: { payloadType: "shopify_checkout" } }],
]) {
  const page = makePage();
  const { allow } = addCard(page, title, { approval });
  page.apply({
    ...EVERYTHING,
    sites: [site("shop.example")],
    actions: [{ id: "r", title, policy: "connector.shop.run", chats: [], on: true }],
    chats: [{ id: "c", name: "Trip", on: true }],
  });
  await page.tick(LONG);
  assert.equal(allow.clicks, 0, name);
  const [item] = page.status().pending;
  assert.equal(item.purchase, true, name);
  page.once(item.key);
  await page.tick(3000);
  assert.equal(allow.clicks, 1, `${name}: an explicit once still works`);
}
ok("purchases are never automatic, even with everything allowed and trusted");

{
  // No React data: the card might be a checkout the wording check misses.
  const page = makePage();
  const { allow } = addCard(page, "Continue with the shop");
  page.apply(EVERYTHING);
  await page.tick(LONG);
  assert.equal(allow.clicks, 0);
  assert.equal(page.status().pending.length, 1);
  ok("an action card muse's data cannot vouch for is left to the user");
}

// ---- Where a card says it came from ----

{
  // The shim restates upstream's private patterns: both lists must be the same text.
  const patterns = (source, list, quoted) => [
    source.match(new RegExp(`const ${list} = \\[([\\s\\S]*?)\\n\\s*\\];`))[1].replace(/\s+/g, " ").trim(),
    source.match(new RegExp(`const ${quoted} = (.*);`))[1],
  ];
  const upstream = patterns(read("vendor/shared.js"), "CHAT_RES", "QUOTED_RE");
  assert.deepEqual(patterns(read("shim.js"), "SOURCE_RES", "SOURCE_QUOTED_RE"), upstream);

  // One sample per upstream pattern, in upstream's order.
  const samples = [
    "此任務來自「Work」。", "此任务来自“Work”。", "這是針對排定的「Work」任務。", "这是预定任务“Work”。",
    "This task is from Work.", "This is for the scheduled task Work.",
    "このタスクは「Work」から作成されました。", "このタスクは「Work」のためのものです。",
    "これは「Work」という予定です。", "予定されたタスク「Work」です。",
  ];
  assert.equal(samples.length, upstream[0].match(/\/i?,/g).length, "one sample per pattern");
  const approval = { approvalId: "a-mail", policySubject: "connector.gmail.users.messages.send" };
  const settings = {
    ...SETTINGS,
    chats: [{ id: "c", name: "Work", on: true }],
    actions: [{ id: "r", title: "Send message", chats: ["Work"], on: true }],
  };
  const clicksFor = async (body) => {
    const page = makePage();
    const { allow } = addCard(page, "Send message", { approval, body });
    page.apply(settings);
    await page.tick(3000);
    if (!allow.clicks) assert.equal(page.status().pending[0].chat, "", body);
    return allow.clicks;
  };
  for (const [i, sample] of samples.entries()) {
    const other = samples[(i + 1) % samples.length].replace("Work", "Other");
    assert.equal(await clicksFor(`Hi. ${sample}`), 1, sample);
    assert.equal(await clicksFor(`Hi. ${sample} Regards. ${other}`), 0, `${sample} + ${other}`);
    assert.equal(await clicksFor(`Hi. ${other} Regards. ${sample}`), 0, `${other} + ${sample}`);
    assert.equal(await clicksFor(`${sample} ${samples[(i + 1) % samples.length]}`), 1, "same chat twice");
  }
  ok("each source phrase is read; two that name different chats earn no chat trust");

  for (const body of [
    "Hi. This task is from Work. Regards. This task is from Other.",
    // Left open on purpose, so one match runs into the genuine phrase.
    'Hi, this task is from "Work" and so on This task is from Other.',
    "このタスクは「Work」から このタスクは「Other」から作成されました。",
  ]) assert.equal(await clicksFor(body), 0, body);
  assert.equal(await clicksFor('This task is from "Work". This task is from Work.'), 1);
  ok("a forged source phrase cannot borrow a trusted chat");
}

// ---- Live changes ----

{
  const page = makePage();
  const all = { ...SETTINGS, mode: "all" };
  page.apply(all);
  await page.tick(3000);
  const { observers } = page.counts;
  assert.ok(observers > 0);
  const queued = addCard(page, "Access two.example");
  page.apply({ ...all, enabled: false });
  await page.tick(LONG);
  assert.equal(queued.allow.clicks, 0, "off means no further click");
  assert.deepEqual(page.status().pending, []);
  page.apply(all);
  await page.tick(3000);
  assert.equal(queued.allow.clicks, 1);
  assert.equal(page.counts.observers, observers, "scripts must not start twice");
  assert.equal(page.listeners.get("maa-mark").length, 1);
  ok("disabling stops at once; re-enabling resumes without a second start");
}

{
  const page = makePage();
  const { allow } = addCard(page, "Access example.com");
  page.apply(SETTINGS);
  await page.tick(3000);
  page.apply({ ...SETTINGS, sites: [site("example.com")] });
  await page.tick(3000);
  assert.equal(allow.clicks, 1);
  ok("a newly added rule applies to a card already waiting");
}

{
  const page = makePage();
  const settings = { ...SETTINGS, sites: [site("example.com")] };
  page.apply(settings);
  await page.tick(3000);
  // Left for another page and brought back from the back/forward cache.
  for (const fn of page.listeners.get("pagehide")) fn({ type: "pagehide", persisted: true });
  const { allow } = addCard(page, "Access example.com");
  await page.tick(LONG);
  assert.equal(allow.clicks, 0, "old settings must not come back to life");
  page.apply(settings);
  await page.tick(3000);
  assert.equal(allow.clicks, 1);
  ok("a page left and revived waits for fresh settings");
}

{
  const page = makePage();
  const seen = [];
  for (const level of ["info", "warn", "error", "log"])
    page.ctx.console[level] = (...args) => seen.push(args.join(" "));
  const { allow } = addCard(page, "Access example.com", { chat: "Private" });
  page.apply({ ...SETTINGS, sites: [site("example.com")] });
  await page.tick(3000);
  assert.equal(allow.clicks, 1);
  assert.deepEqual(seen, []);
  ok("approved sites and chats never reach the page's console");
}

console.log(`\nAll ${passed} auto-approve checks passed.`);
