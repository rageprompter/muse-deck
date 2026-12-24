// Offline tests for src-tauri/src/avatar/page.js: the script that takes
// a still of the account's Muse avatar, run in node:vm on a small fake
// DOM. Pixels are faked, so this proves which picture is chosen and that
// every doubt ends in none, not how live muse.ai pages look.
// Run: node tests/avatar.test.mjs
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import vm from "node:vm";

const source = readFileSync(
  new URL("../src-tauri/src/avatar/page.js", import.meta.url),
  "utf8",
).trimEnd();

let passed = 0;
const ok = (label) => console.log(`PASS ${++passed} ${label}`);

const TAINTED = "https://other.example/";
const PNG = "data:image/png;base64,";

class El {
  constructor(tagName, props = {}, children = []) {
    Object.assign(this, { tagName, side: 40, attrs: {}, style: {}, background: "none" }, props);
    this.children = children;
    for (const child of children) child.parentElement = this;
  }
  getAttribute(name) { return this.attrs[name] ?? null; }
  setAttribute(name, value) { this.attrs[name] = value; }
  getBoundingClientRect() { return { width: this.side, height: this.side }; }
  querySelectorAll() { return this.children.flatMap((c) => [c, ...c.querySelectorAll()]); }
  closest(selector) {
    const match = (el) =>
      selector === "svg" ? el.tagName === "svg" : selector === `[data-testid="${el.attrs["data-testid"]}"]`;
    for (let el = this; el; el = el.parentElement) if (match(el)) return el;
    return null;
  }
  cloneNode() { return new El(this.tagName, { attrs: { ...this.attrs } }); }
  get outerHTML() { return `<${this.tagName} ${this.name ?? ""}>`; }
}

const img = (src, props) =>
  new El("IMG", { src, currentSrc: src, complete: true, naturalWidth: 80, naturalHeight: 80, ...props });
const avatar = (children, props) => new El("BUTTON", props, children);

/** Runs start, waits, runs read. Returns [start, read, what was drawn]. */
async function run(avatars, { url = "https://muse.ai/", loopback = false, corsAllowed = true, top = true, readUrl, planted } = {}) {
  const drawn = [];
  const context = {
    location: new URL(url),
    document: {
      querySelectorAll: (selector) => {
        assert.equal(selector, '[data-hatch-avatar-interaction="true"]');
        return avatars;
      },
      createElement: () => {
        let last;
        return {
          getContext: () => ({
            drawImage: (el) => drawn.push((last = el)),
            getImageData: (x, y, w, h) => {
              if (last.src?.startsWith(TAINTED) && !last.crossOrigin) throw new Error("SecurityError");
              const data = new Uint8ClampedArray(w * h * 4);
              if (last.paint !== "transparent")
                for (let i = 0; i < data.length; i += 4)
                  data.set([last.paint === "flat" ? 9 : (i / 4) % 256, 0, 0, 255], i);
              return { data };
            },
          }),
          toDataURL: (type) => (assert.equal(type, "image/png"), PNG + "AAAA"),
        };
      },
    },
    getComputedStyle: (el) => ({ backgroundImage: el.background, color: "red" }),
    Image: class {
      naturalWidth = 80;
      naturalHeight = 80;
      set src(value) {
        this.url = value;
        queueMicrotask(this.crossOrigin && !corsAllowed ? this.onerror : this.onload);
      }
      get src() { return this.url; }
    },
    XMLSerializer: class { serializeToString(el) { return JSON.stringify(el.attrs); } },
    // A hidden page: animation frames never come.
    requestAnimationFrame: () => {},
    setTimeout: (fn) => queueMicrotask(fn),
  };
  context.window = context;
  context.top = top ? context : {};
  vm.createContext(context);
  const call = (read) => vm.runInContext(`(${source})(${loopback}, ${read})`, context);
  const started = call(false);
  await new Promise((resolve) => setImmediate(resolve));
  if (planted) context.__museDeckAvatar = planted;
  if (readUrl) context.location = new URL(readUrl);
  const result = call(true);
  assert.ok(readUrl || !("__museDeckAvatar" in context), "the slot is emptied by reading");
  return [started, result, drawn.at(-1)];
}
const taken = async (...args) => {
  const [started, result, drawn] = await run(...args);
  assert.deepEqual([started, result], [true, PNG + "AAAA"]);
  return drawn;
};
const nothing = async (...args) => assert.equal((await run(...args))[1], null);

const photo = "https://muse.ai/me.png";
assert.equal((await taken([avatar([img(photo)])])).src, photo);
assert.equal((await taken([img(photo)])).src, photo);
ok("an <img> inside the avatar, or the avatar itself, is drawn");

const canvas = new El("CANVAS", { width: 80, height: 80 });
assert.equal(await taken([avatar([canvas])]), canvas);
const video = new El("VIDEO", { videoWidth: 80, videoHeight: 60 });
assert.equal(await taken([avatar([video])]), video);
assert.equal((await taken([avatar([img(photo), video])])).src, photo);
ok("canvas and video give a still, a photo beside them wins");

assert.match((await taken([avatar([new El("svg")])])).src, /^data:image\/svg\+xml;/);
const masked = new El("svg", {}, [new El("image", { attrs: { "xlink:href": photo } })]);
assert.equal((await taken([avatar([masked])])).src, photo);
assert.equal((await taken([avatar([], { background: `url("${photo}")` })])).src, photo);
ok("inline SVG, a photo masked by an SVG, and a background image work");

assert.equal((await taken([avatar([img(TAINTED + "a.png")])])).crossOrigin, "anonymous");
await nothing([avatar([img(TAINTED + "a.png")])], { corsAllowed: false });
ok("a cross-origin photo is refetched, or given up on quietly");

await nothing([avatar([img(photo, { paint: "transparent" })])]);
await nothing([avatar([img(photo, { paint: "flat" })])]);
await nothing([avatar([new El("CANVAS", { width: 0, height: 0 })])]);
ok("transparent, one-colour and empty pictures count as none");

const other = "https://muse.ai/other.png";
await nothing([avatar([img(photo)]), avatar([img(other)])]);
await nothing([avatar([img(photo), img(other)])]);
await nothing([]);
ok("two different pictures, or no avatar at all, choose nothing");

assert.equal((await taken([avatar([img(photo)]), avatar([img(photo)])])).src, photo);
const row = new El("LI", { attrs: { "data-testid": "hatch-thread-row" } }, [avatar([img(other)])]);
assert.equal((await taken([row.children[0], avatar([img(photo)])])).src, photo);
assert.equal((await taken([avatar([img(other)], { side: 0 }), avatar([img(photo)])])).src, photo);
assert.equal((await taken([avatar([img(photo), img(other, { side: 12 })])])).src, photo);
ok("repeats agree; other chats, hidden avatars and badges are ignored");

const ring = new El("svg");
await nothing([avatar([img(photo, { complete: false }), ring])]);
await nothing([avatar([img(TAINTED + "a.png"), ring])], { corsAllowed: false });
ok("decoration never stands in for a photo that is not available");

const page = [avatar([img(photo)])];
for (const url of ["https://accounts.google.com/", "https://muse.ai.evil.example/", "https://notmuse.ai/", "http://muse.ai/", "http://127.0.0.1:1/"])
  assert.deepEqual((await run(page, { url })).slice(0, 2), [null, null]);
await taken(page, { url: "https://www.muse.ai/" });
await taken(page, { url: "http://127.0.0.1:1/", loopback: true });
assert.equal((await run(page, { top: false }))[0], null);
assert.equal((await run(page, { readUrl: "https://accounts.google.com/" }))[1], null);
ok("runs only in the main frame of muse.ai pages");

assert.equal((await run(page, { planted: PNG + "A".repeat(64 * 1024) }))[1], null);
assert.equal((await run(page, { planted: { length: 1 } }))[1], null);
ok("an oversized or odd result planted by the page is not handed over");

console.log(`\nALL ${passed} CHECKS PASSED`);
