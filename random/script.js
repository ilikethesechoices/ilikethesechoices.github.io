const DEFAULT_CUTOFF = 750;
// Folder for the secret icons, relative to the page. Start it with "/" to count from the site root.
const ICON_BASE = "icons/";

// Image mapping (entry text -> image filename).
const imageMap = {
  "janku": "suigintou.png",
  "kashira": "kanaria.png",
  "desu": "suiseiseki.png",
  "boku": "souseiseki.png",
  "dawa": "shinku.png",
  "nano": "hinaichigo.png",
  "unyuu": "hinaichigo.png",
  "masta": "kirakishou.png",
  "dody": "dody.png",
  "cai": "blueguy.png"
};

// Parameters go before the #, but are also accepted on the end of a share link.
// "?" and "&" never occur in the link data, so the first one marks where they start.
const [code, extra = ""] = window.location.hash.slice(1).split(/[?&](.*)/s);
const params = new URLSearchParams(window.location.search);
new URLSearchParams(extra).forEach((value, key) => params.set(key, value));
const form = document.getElementById("placeholder-text");
const container = document.getElementById("randomizer");
const errorText = document.getElementById("errorText");

// bg parameter: a URL, or a Catbox filename as shorthand.
const useCutoffInput = document.getElementById("useCutoffInput");
const cutoffFields = document.getElementById("cutoffFields");
function syncCutoffFields() {
  cutoffFields.hidden = cutoffFields.disabled = !useCutoffInput.checked;
}
useCutoffInput.addEventListener("change", syncCutoffFields);
syncCutoffFields(); // browsers can restore the checkbox on reload

const bg = params.get("bg");
if (bg) {
  const bgUrl = /^[a-z0-9]{6}\.[a-z]{2,5}$/.test(bg) ? `https://files.catbox.moe/${bg}` : bg;
  document.body.style.backgroundImage = `url(${JSON.stringify(bgUrl)})`;
}

// ---- Pick logic ----

// Generate a pseudo-random number influenced by entry content and order.
function generateEntryInfluencedRandomNumber(seed, decodedEntries) {
  const a = 1664525;
  const c = 1013904223;
  const m = Math.pow(2, 32);
  let totalScore = 0;
  for (let i = 0; i < decodedEntries.length; i++) {
    let entryScore = 0;
    for (let j = 0; j < decodedEntries[i].length; j++) {
      entryScore = entryScore + decodedEntries[i].codePointAt(j);
    }
    totalScore = totalScore + entryScore * (i + 1);
  }
  // Scale totalScore to have the same number of digits as the seed.
  const seedDigits = seed.toString().length;
  const totalScoreDigits = totalScore.toString().length;
  if (totalScoreDigits < seedDigits) {
    totalScore = totalScore * Math.pow(10, seedDigits - totalScoreDigits);
  }
  const randomNumber = (a * (seed + totalScore) + c) % m;
  return Math.floor(randomNumber / m * decodedEntries.length) + 1;
}

// No cutoff: every entry counts and the newest entry's post number is the seed,
// so unrelated posts don't change the result.
// Cutoff: cutoffId is both the cutoff and the seed, otherwise the Nth post is used.
function computePick({ ids, entries }, useCutoff, cutoffId, cutoffCount) {
  const lastId = ids[ids.length - 1];
  let seed;
  let atCutoff = true;
  if (!useCutoff) {
    seed = entries[entries.length - 1].id;
  } else if (cutoffId) {
    seed = cutoffId;
    atCutoff = lastId >= seed;
  } else {
    const n = cutoffCount || DEFAULT_CUTOFF;
    atCutoff = ids.length >= n;
    seed = atCutoff ? ids[n - 1] : lastId; // preview only, no winner
  }
  return { seed, atCutoff, pool: entries.filter(e => e.id <= seed) };
}

// Poster ID -> avatar, the same way the userscript does it, so faces match the thread.
// Without an ID, the entry text is hashed (FNV-1a) instead.
function avatarFor({ uid, text }) {
  if (uid?.length === 6) return generateAvatar(uid);
  let hash = 0x811c9dc5;
  for (let i = 0; i < text.length; i++) hash = Math.imul(hash ^ text.charCodeAt(i), 0x01000193);
  return generateAvatar((hash >>> 8).toString(16).padStart(6, "0"));
}

// ---- Display ----

function el(tag, className, ...kids) {
  const node = document.createElement(tag);
  if (className) node.className = className;
  node.append(...kids);
  return node;
}

// ---- Post markdown ----

// Builds DOM nodes only (never innerHTML), since anyone can craft a share link.
const wrap = (tag, className) => m => el(tag, className, ...format(m[1]));
const around = (className, open, close) => m => el("span", className, open, ...format(m[1]), close);
const line = className => m => el("span", className, m[0][0], ...format(m[0], 1));
const spoiler = m => {
  const node = wrap("span", "spoiler")(m);
  node.tabIndex = 0; // lets a tap reveal it
  return node;
};

const MARKUP = [
  [/\[code\]([\s\S]*?)\[\/code\]/g, m => el("code", "codeText", m[1])],
  [/\[aa\]([\s\S]*?)\[\/aa\]/g, m => el("span", "aa", m[1])],
  [/\[moe\]([\s\S]*?)\[\/moe\]/g, wrap("span", "moeText")],
  [/\[doom\]([\s\S]*?)\[\/doom\]/g, wrap("span", "doomText")],
  [/\[board\]([\s\S]*?)\[\/board\]/g, wrap("span", "boardText")],
  [/\[spoiler\]([\s\S]*?)\[\/spoiler\]/g, spoiler],
  [/\*\*([^\n]+?)\*\*/g, spoiler],
  [/==([^\n]+?)==/g, wrap("span", "redText")],
  [/'''([^\n]+?)'''/g, wrap("strong", "")],
  [/''([^\n]+?)''/g, wrap("em", "")],
  [/__([^\n]+?)__/g, wrap("u", "")],
  [/~~([^\n]+?)~~/g, wrap("s", "")],
  [/\(\(\(([^\n]+?)\)\)\)/g, around("echoText", "(((", ")))")],
  [/\/\/\/([^\n]+?)\\\\\\/g, around("slopedText", "///", "\\\\\\")],
  [/https?:\/\/[^\s<>\[\]]+/g, m => m[0]], // plain text, so "__" etc. in a URL stay as typed
  [/(?<![^\n])<[^\n]*/g, line("pinkText")],
  [/(?<![^\n])>(?!>\d|>>\/)[^\n]*/g, line("greenText")],
];

// Repeatedly takes whichever tag starts first; ties go to the earlier rule.
function format(text, start = 0) {
  const nodes = [];
  let pos = start;
  for (;;) {
    let match, build;
    for (const [pattern, make] of MARKUP) {
      pattern.lastIndex = pos;
      const m = pattern.exec(text);
      if (m && (!match || m.index < match.index)) [match, build] = [m, make];
    }
    if (!match) break;
    nodes.push(text.slice(pos, match.index), build(match));
    pos = match.index + match[0].length;
  }
  nodes.push(text.slice(pos));
  return nodes;
}

function makeRow(entry) {
  const image = el("img");
  if (Object.hasOwn(imageMap, entry.text)) {
    image.src = ICON_BASE + imageMap[entry.text];
  } else {
    const avatar = avatarFor(entry);
    image.src = avatar.url;
    image.title = avatar.title;
    image.className = "generated";
  }
  image.alt = "";
  return el("div", "entry-container",
    el("div", "icon-container", image),
    el("div", "entry-name", el("span", "", "Anonymous"),
      ...(entry.uid ? [el("span", "", "ID: " + entry.uid)] : []),
      el("span", "", "No." + entry.id)),
    el("div", "entry-text", ...format(entry.text)));
}

function show({ seed, atCutoff, pool, customSeed }) {
  const winningIndex = atCutoff
    ? generateEntryInfluencedRandomNumber(seed, pool.map(e => e.text))
    : 0;
  const rows = pool.map(makeRow);
  const skip = params.get("skip") === "true";

  const info = el("p", "info", atCutoff
    ? `${customSeed ? "Custom seed" : "Seed"} ${seed}, ${pool.length} entries. Reload to replay.`
    : `The thread hasn't reached the cutoff yet, so there's no winner. ${pool.length} entries so far.`);
  container.before(info);

  document.body.classList.add("picked");
  if (!skip && atCutoff) rows.forEach(row => row.classList.add("entry-folded"));
  container.replaceChildren(...rows);

  if (!atCutoff) return;
  if (skip) {
    const winner = rows[winningIndex - 1];
    winner.classList.add("winner");
    container.prepend(winner);
  } else {
    unfold(rows, () => spin(rows, winningIndex));
  }
}

// ---- Animation ----

function unfold(rows, done) {
  const n = rows.length;
  const duration = Math.min(Math.max(n * 100, 500), 5000);
  rows.forEach((row, i) => { row.style.transitionDelay = (duration / n) * i + "ms"; });
  setTimeout(() => rows.forEach(row => row.classList.add("entry-appear")), 10);

  const last = rows[n - 1];
  last.addEventListener("transitionend", function onEnd(event) {
    if (event.propertyName !== "transform") return;
    last.removeEventListener("transitionend", onEnd);
    rows.forEach(row => {
      row.classList.remove("entry-folded", "entry-appear");
      row.removeAttribute("style");
    });
    done();
  });
}

// Three full cycles, then stop on the winner, slowing over the last 10 steps.
function spin(rows, winningIndex) {
  const n = rows.length;
  const baseDelay = Math.min(Math.max(n * 50, 1000), 5000) / n;
  const total = 3 * n + winningIndex;
  let i = 0;
  (function step() {
    if (i > 0) rows[(i - 1) % n].classList.remove("selection-frame");
    const row = rows[i % n];
    if (++i === total) {
      row.classList.add("winner");
      setTimeout(() => rise(row), 1000);
      return;
    }
    row.classList.add("selection-frame");
    const slow = Math.max(0, 10 - (total - i)) / 10;
    setTimeout(step, baseDelay + 600 * slow * slow);
  })();
}

// Bubble the winner up to the top.
function rise(winner) {
  let position = [...container.children].indexOf(winner);
  const stepDelay = Math.min(Math.max(position * 200, 500), 3000) / position;
  (function up() {
    if (position <= 0) return;
    container.insertBefore(winner, container.children[--position]);
    setTimeout(up, stepDelay);
  })();
}

// ---- Share links ----

// The link holds only what a replay needs: seed, cutoff state and the pooled
// entries, deflated and base64url encoded. Stored by column (post number
// differences, poster IDs, texts) because that compresses better.
const pipe = (input, stream) => new Response(new Blob([input]).stream().pipeThrough(stream));

async function encodeSpin({ seed, atCutoff, pool, customSeed }) {
  const steps = pool.map((e, i) => e.id - (i ? pool[i - 1].id : 0));
  const uids = pool.map(e => (e.uid || "").padEnd(6)).join("");
  const texts = pool.map(e => e.text);
  const packed = pipe(JSON.stringify([seed, +atCutoff, steps, uids, texts, +Boolean(customSeed)]), new CompressionStream("deflate-raw"));
  const bytes = new Uint8Array(await packed.arrayBuffer());
  return btoa(Array.from(bytes, b => String.fromCharCode(b)).join(""))
    .replaceAll("+", "-").replaceAll("/", "_").replace(/=+$/, "");
}

async function decodeSpin(code) {
  const binary = atob(code.replaceAll("-", "+").replaceAll("_", "/"));
  const bytes = Uint8Array.from(binary, c => c.charCodeAt(0));
  const [seed, atCutoff, steps, uids, texts, customSeed] = await pipe(bytes, new DecompressionStream("deflate-raw")).json();
  let id = 0;
  const pool = steps.map((step, i) => ({ id: id += step, uid: uids.slice(i * 6, i * 6 + 6).trim(), text: texts[i] }));
  return { seed, atCutoff: Boolean(atCutoff), pool, customSeed: Boolean(customSeed) };
}

// ---- Form ----

const share = document.getElementById("share");
const shareLink = document.getElementById("shareLink");
const copyButton = document.getElementById("copyButton");
const linkInfo = document.getElementById("linkInfo");
let latest = 0;

// Rebuild the link whenever the form changes.
async function updateLink() {
  const ticket = ++latest;
  share.hidden = true;
  errorText.textContent = "";
  copyButton.textContent = "Copy link";
  const raw = document.getElementById("jsonInput").value.trim();
  if (!raw) return;

  let data;
  try {
    data = JSON.parse(raw);
  } catch {
    data = null;
  }
  if (data?.type !== "random-picker" || !data.ids?.length || !data.entries?.length) {
    errorText.textContent = "That isn't picker JSON. Use Random pick on a post again and paste the result.";
    return;
  }

  const result = computePick(
    data,
    useCutoffInput.checked,
    Number(document.getElementById("cutoffIdInput").value),
    Number(document.getElementById("cutoffCountInput").value));
  if (!result.pool.length) {
    errorText.textContent = "No entries at or before that cutoff.";
    return;
  }

  // A custom seed replaces only the number fed to the pick. The cutoff still decides the pool.
  const seedInput = document.getElementById("seedInput");
  if (!seedInput.validity.valid) {
    errorText.textContent = "The custom seed must be a whole number from 0 to 999999999.";
    return;
  }
  if (seedInput.value !== "") {
    result.seed = Number(seedInput.value);
    result.customSeed = true;
  }

  const url = new URL(window.location.href);
  url.hash = await encodeSpin(result);
  if (url.protocol.startsWith("http")) url.pathname = url.pathname.replace(/index\.html$/, "");
  if (ticket !== latest) return; // the form changed while compressing
  if (params.get("skip") === "true") url.searchParams.set("skip", "true");

  if (bg) url.searchParams.set("bg", bg);
  shareLink.href = url.href;
  linkInfo.textContent = `${url.href.length} characters.`
    + (result.atCutoff ? "" : " Cutoff not reached: this link is a preview with no winner.");
  share.hidden = false;
}

form.addEventListener("input", updateLink);
form.addEventListener("submit", event => event.preventDefault());
copyButton.addEventListener("click", () => {
  navigator.clipboard.writeText(shareLink.href).then(
    () => { copyButton.textContent = "Copied"; },
    () => { errorText.textContent = "Couldn't copy. Right-click \"Open spin\" and copy the link."; });
});

// A shared link plays immediately; otherwise show the form.
window.addEventListener("hashchange", () => window.location.reload());
if (code) {
  decodeSpin(code).then(show, () => { errorText.textContent = "That spin link is broken or got cut off."; });
} else {
  updateLink();
}