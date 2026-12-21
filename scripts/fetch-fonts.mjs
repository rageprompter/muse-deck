// Fetch the Hermes theme fonts (OFL) into src/assets/fonts/.
// Font binaries are not committed; CI runs this before building, and the
// app itself only ever loads the bundled local files (CSP is 'self').
// Every download is verified against a pinned SHA-256.
import { createHash } from "node:crypto";
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const root = join(dirname(fileURLToPath(import.meta.url)), "..");
const outDir = join(root, "src", "assets", "fonts");
mkdirSync(outDir, { recursive: true });

// family query -> { weight: [file name, pinned sha256] }
const FONTS = {
  "Mona+Sans:wght@400;500;600;700": {
    400: ["MonaSans-400.ttf", "d5082b3b520cd7f5c69b8977ffc830566dc8a411bb9f026b72084a4dc043fa73"],
    500: ["MonaSans-500.ttf", "4f85db0deaf631146864a400205e157fd1b5f909ad2c9913ff4dc1952b88bd2b"],
    600: ["MonaSans-600.ttf", "61316d21d8c0d5c13661c9d55ff527228c5ed9c83d4b04879ac8909554e9a6a6"],
    700: ["MonaSans-700.ttf", "285175e4437cdd71826e3e55eb1096c6c9210d0e55a6170134c626b66a0df889"],
  },
  "Oswald:wght@200;400;500;600": {
    200: ["Oswald-200.ttf", "a84486e55a6909ef9c4baf07b9fdb885d4a854a0860d86d96e06d69c378d685a"],
    400: ["Oswald-400.ttf", "bd6ff5a83bcdc92d7aac6dbb16e4dd2b0b0320bec6402bb81f5dd9735b500e46"],
    500: ["Oswald-500.ttf", "edca7f2098242ead25675251ac9c35ecd2a9d001e4bcb641e07471148b6c365b"],
    600: ["Oswald-600.ttf", "20987dd8fd1d3e9ab087a55cb90e98081c873c729c113043e0bfb1ef0f9e0bd7"],
  },
  "JetBrains+Mono:wght@400;600": {
    400: ["JetBrainsMono-400.ttf", "44ce4a84f20d60f24539bd0cef11f79c29e38609e0f8adf18551c9794a5d9dc3"],
    600: ["JetBrainsMono-600.ttf", "df54dbfafba61d4911eb3dab9bba2d20531fb009f01d64dd42fa96ab862584d8"],
  },
  "Playfair+Display:wght@500;600;700": {
    500: ["PlayfairDisplay-500.ttf", "b60ffb0ee2b4e09d71d67ff3ea16d6a23cf2e0cf637c5f4e36fff2e3b1465252"],
    600: ["PlayfairDisplay-600.ttf", "8ab6a1db2d7caeb46c742371da500d0f3de1dc6ec6bea2aef0106f678d7a1f8d"],
    700: ["PlayfairDisplay-700.ttf", "adefc53e7b3d483f1fa5e85edd82b7689ca79db25a1f6786bd7949cdcfeec601"],
  },
};

const sha256 = (buf) => createHash("sha256").update(buf).digest("hex");
const UA = "Mozilla/5.0 (Windows NT 10.0; Win64; x64) Chrome/120.0 Safari/537.36";

for (const [query, weights] of Object.entries(FONTS)) {
  const needed = Object.entries(weights).filter(([weight, [name, hash]]) => {
    const path = join(outDir, name);
    return !(existsSync(path) && sha256(readFileSync(path)) === hash);
  });
  if (needed.length === 0) continue;

  const cssRes = await fetch(`https://fonts.googleapis.com/css2?family=${query}&display=swap`, {
    headers: { "User-Agent": UA },
  });
  if (!cssRes.ok) throw new Error(`font CSS ${query}: HTTP ${cssRes.status}`);
  const css = await cssRes.text();

  const byWeight = new Map();
  for (const block of css.matchAll(/@font-face\s*\{([^}]*)\}/g)) {
    const weight = block[1].match(/font-weight:\s*(\d+)/)?.[1];
    const url = block[1].match(/url\((https:[^)]+)\)/)?.[1];
    if (weight && url) byWeight.set(weight, url);
  }

  for (const [weight, [name, hash]] of needed) {
    const url = byWeight.get(String(weight));
    if (!url) throw new Error(`no font URL for ${query} weight ${weight}`);
    const res = await fetch(url, { headers: { "User-Agent": UA } });
    if (!res.ok) throw new Error(`${name}: HTTP ${res.status}`);
    const buf = Buffer.from(await res.arrayBuffer());
    const actual = sha256(buf);
    if (actual !== hash) {
      throw new Error(`${name}: sha256 mismatch (got ${actual}, pinned ${hash})`);
    }
    writeFileSync(join(outDir, name), buf);
    console.log(`fetched ${name} (${buf.length} bytes, sha256 ok)`);
  }
}

// App icons are binary and likewise not committed in this copy; fetch them
// from the pinned upstream commit (MIT) with pinned hashes.
const UPSTREAM = "https://raw.githubusercontent.com/moccalatte/muse-deck/73e2eb38772e611e47c97050ef091b9c802bb5b3";
const ICONS = [
  ["src-tauri/icons/128x128.png", "64fee45e19a8ce0578d517d821c8adc4e310cd4f9e0f859593e151940c9138a5"],
  ["src-tauri/icons/128x128@2x.png", "19a8ceb9a68d5eb0f3443626621437eeeb220a23867f27aaa40525fb30a4c5fa"],
  ["src-tauri/icons/32x32.png", "63c70ee6859ac0eea58d529e6c6dad04a736d6c400eccb7fbf023a04ddb911ae"],
  ["src-tauri/icons/64x64.png", "cd5d7135f58fa0b0467d4233aa52d76b7f412fcce36355679ffc6dedd0f51136"],
  ["src-tauri/icons/Square107x107Logo.png", "0a027ec25bc2e15afbececc61646107ec33015e272f66412dcd76e082ebfcb3d"],
  ["src-tauri/icons/Square142x142Logo.png", "14ee356a1acb93ab20ca2ddbb5aa94f82055ba7783bd42a03fa16cba295d053d"],
  ["src-tauri/icons/Square150x150Logo.png", "7f339320c0e3f314443ad9b20a0293b529fb00401d293faf0ab75be0066b1838"],
  ["src-tauri/icons/Square284x284Logo.png", "6bc89fbe3c45e1b6a7f85b93f4e9a0a423abc63d1002a4221cdf461760b86806"],
  ["src-tauri/icons/Square30x30Logo.png", "32589cfac61d02ade154752f150fedec35c6840929ab17554cff5366a4a54f3d"],
  ["src-tauri/icons/Square310x310Logo.png", "8f830187b2afc4f7e50975d7bdccb29b6b8ce3fec5f4d50490ba76fc5d046a96"],
  ["src-tauri/icons/Square44x44Logo.png", "2397ab58d8df8694572b2ec7024d7e6c36b0079b6dc367befe3aff9d5c7615a9"],
  ["src-tauri/icons/Square71x71Logo.png", "cfc7f535c9be0b72afc0c088ea60c742dc05d9afd0023620f741b3b3771cee48"],
  ["src-tauri/icons/Square89x89Logo.png", "9e813fb0ece8adadcad1fca1829f315b93f8619c046ce3693f68d12b893a7a7a"],
  ["src-tauri/icons/StoreLogo.png", "62bcbb3439d02c7eb213efd30a89d20119d7ef49b64866864fb43d67af529bba"],
  ["src-tauri/icons/icon.icns", "41b8da28c1a2cc2fca3fb7340a0f7d6ea4588659f802bb1a5273af09ba00404e"],
  ["src-tauri/icons/icon.ico", "937839cd0d784971a83af6cd21b23d64328174286329d63a2ff937d26c3962cd"],
  ["src-tauri/icons/icon.png", "7fefa2e66de49ed12cdd3cd8205c88d0992ad4b378b839e98777ded7737c59f0"],
];
for (const [rel, hash] of ICONS) {
  const path = join(root, rel);
  if (existsSync(path) && sha256(readFileSync(path)) === hash) continue;
  const res = await fetch(`${UPSTREAM}/${rel.split("/").map(encodeURIComponent).join("/")}`);
  if (!res.ok) throw new Error(`${rel}: HTTP ${res.status}`);
  const buf = Buffer.from(await res.arrayBuffer());
  if (sha256(buf) !== hash) throw new Error(`${rel}: sha256 mismatch`);
  mkdirSync(dirname(path), { recursive: true });
  writeFileSync(path, buf);
  console.log(`fetched ${rel} (${buf.length} bytes, sha256 ok)`);
}
console.log("fonts and icons ready");
