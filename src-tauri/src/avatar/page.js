// Takes one small still of the account's own Muse avatar. avatar.rs
// evaluates this twice, because an engine cannot hand a promise back:
// `read` false starts the capture and answers whether one is under way,
// `read` true collects the finished PNG data URL.
// The only markup known for the avatar is the attribute below, so every
// doubt ends as "no picture" and the shell keeps showing the initial.
(function (allowLoopback, read) {
  const SLOT = '__museDeckAvatar';
  const SELECTOR = '[data-hatch-avatar-interaction="true"]';
  // Rows of other chats, which may show somebody else.
  const OTHER_CHATS = '[data-testid="hatch-thread-row"]';
  const SIZE = 96;
  const MIN_SIDE = 16;

  // The address can change between the shell's own check and this run.
  const host = location.hostname;
  const muse = location.protocol === 'https:' && (host === 'muse.ai' || host.endsWith('.muse.ai'));
  const local = allowLoopback && (host === '127.0.0.1' || host === 'localhost');
  if (window.top !== window || !(muse || local)) return null;

  if (read) {
    const done = window[SLOT];
    delete window[SLOT];
    // The page can put anything here; never hand Rust more than avatar.rs
    // would accept (MAX_DATA_URL).
    return typeof done === 'string' && done.length <= 65536 ? done : null;
  }

  const box = (el) => el.getBoundingClientRect();
  const shown = (el) => Math.min(box(el).width, box(el).height) >= MIN_SIDE;

  // What an avatar element paints: photos first, then drawing surfaces
  // (often animating over a still photo), vectors, and backgrounds.
  // Falling from a failed photo to its decorative ring or backdrop would
  // show the wrong thing, so only the first kind present is used.
  function sourcesOf(avatar) {
    // Badges and icons on top of the avatar are much smaller than it.
    const least = Math.min(box(avatar).width, box(avatar).height) / 2;
    const parts = [avatar, ...avatar.querySelectorAll('*')].filter(
      (el) => shown(el) && Math.min(box(el).width, box(el).height) >= least,
    );
    const photos = [];
    const surfaces = [];
    const vectors = [];
    const backgrounds = [];
    for (const el of parts) {
      const tag = el.tagName.toLowerCase();
      if (tag === 'img') {
        const url = el.currentSrc || el.src;
        // A later attempt gets it; nothing else may stand in for it.
        if (!el.complete) throw new Error('still loading');
        if (el.naturalWidth && url) photos.push({ key: url, url, el });
      } else if (tag === 'canvas' || tag === 'video') {
        surfaces.push({ key: el, el });
      } else if (tag === 'image') {
        // A photo inside an SVG, usually there for the round mask.
        const url = el.getAttribute('href') || el.getAttribute('xlink:href');
        if (url) photos.push({ key: url, url });
      } else if (tag === 'svg') {
        // Nested ones are drawn as part of their parent.
        if (!el.parentElement?.closest('svg')) vectors.push({ key: el.outerHTML, svg: el });
      }
      const url = /^url\((["']?)(.+)\1\)$/.exec(getComputedStyle(el).backgroundImage)?.[2];
      if (url) backgrounds.push({ key: url, url });
    }
    return [photos, surfaces, vectors, backgrounds].find((kind) => kind.length) || [];
  }

  // Two different pictures mean two different people, or a guess.
  function pick() {
    const found = new Map();
    for (const avatar of document.querySelectorAll(SELECTOR)) {
      if (!shown(avatar) || avatar.closest(OTHER_CHATS)) continue;
      for (const source of sourcesOf(avatar)) found.set(source.key, source);
    }
    return found.size === 1 ? [...found.values()][0] : null;
  }

  function load(url) {
    return new Promise((resolve, reject) => {
      const img = new Image();
      // Refetches a cross-origin picture in a way the canvas may read,
      // if its server allows that. An <img> stays within the page's
      // image policy, where fetch() would need its connect policy too.
      if (!/^(data|blob):/.test(url)) img.crossOrigin = 'anonymous';
      img.onload = () => resolve(img);
      img.onerror = reject;
      img.src = url;
    });
  }

  function vectorUrl(svg) {
    const copy = svg.cloneNode(true);
    // Outside the page the vector has neither its CSS size nor colour.
    copy.setAttribute('xmlns', 'http://www.w3.org/2000/svg');
    copy.setAttribute('width', box(svg).width);
    copy.setAttribute('height', box(svg).height);
    copy.style.color = getComputedStyle(svg).color;
    const text = new XMLSerializer().serializeToString(copy);
    return 'data:image/svg+xml;charset=utf-8,' + encodeURIComponent(text);
  }

  // Throws on a cross-origin picture, answers null on an empty one.
  function still(el) {
    const width = el.videoWidth || el.naturalWidth || el.width;
    const height = el.videoHeight || el.naturalHeight || el.height;
    const side = Math.min(width, height);
    if (!side) return null;
    const canvas = document.createElement('canvas');
    canvas.width = canvas.height = SIZE;
    const ctx = canvas.getContext('2d');
    ctx.drawImage(el, (width - side) / 2, (height - side) / 2, side, side, 0, 0, SIZE, SIZE);
    const { data } = ctx.getImageData(0, 0, SIZE, SIZE);
    // One flat colour is a placeholder or an unpainted surface.
    const low = [255, 255, 255];
    const high = [0, 0, 0];
    let visible = 0;
    for (let i = 0; i < data.length; i += 4) {
      if (data[i + 3] < 128) continue;
      visible++;
      for (let c = 0; c < 3; c++) {
        low[c] = Math.min(low[c], data[i + c]);
        high[c] = Math.max(high[c], data[i + c]);
      }
    }
    const flat = high.every((value, c) => value - low[c] < 8);
    return flat || visible < (SIZE * SIZE) / 20 ? null : canvas.toDataURL('image/png');
  }

  // A WebGL canvas can only be read in the frame that painted it. Hidden
  // pages get no frames, hence the timer.
  const frame = () =>
    new Promise((resolve) => {
      requestAnimationFrame(resolve);
      setTimeout(resolve, 500);
    });

  async function capture(source) {
    if (source.svg) return still(await load(vectorUrl(source.svg)));
    if (!source.el) return still(await load(source.url));
    await frame();
    try {
      return still(source.el);
    } catch (e) {
      return source.url ? still(await load(source.url)) : null;
    }
  }

  try {
    delete window[SLOT];
    const source = pick();
    if (!source) return false;
    capture(source).then(
      (png) => { window[SLOT] = png; },
      () => {},
    );
    return true;
  } catch (e) {
    return false;
  }
})
