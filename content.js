// Quackboxd content script. Runs at document_start on every letterboxd.com page.
// It only adds classes to <html> and its own nodes (the aura); it never moves Letterboxd's nodes,
// so their React components keep working. The look itself is theme.css.

// posterBadges and ptPanel are the streaming features; myServices holds TMDB provider ids.
// The TMDB key is never here: this object is mirrored into the page's localStorage.
const DEFAULTS = { enabled: true, showAds: false, autoScale: true, posterBadges: true, ptPanel: true, ptBR: true, myServices: [] };
const root = document.documentElement;
let settings = { ...DEFAULTS };

// chrome.storage is async, so a changed setting would flash back to its default on each load.
// The last settings are mirrored in the page's localStorage and applied before the first paint.
// On a new device the mirror is empty and the defaults show once, until storage answers.
const MIRROR = "lbx-settings";
try {
  const mirrored = JSON.parse(localStorage.getItem(MIRROR) || "null");
  if (mirrored && typeof mirrored === "object") {
    for (const key of Object.keys(DEFAULTS)) if (key in mirrored) settings[key] = mirrored[key];
  }
} catch {}

function applySettings() {
  root.classList.toggle("lbx-off", !settings.enabled);
  root.classList.toggle("lbx-ads", Boolean(settings.showAds));
  try {
    localStorage.setItem(MIRROR, JSON.stringify(settings));
  } catch {}
  applyZoom();
  refreshStreaming(true);
  if (document.body) {
    applyLanguage();
    addHeaderLinks();
  }
}

root.classList.toggle("lbx-off", !settings.enabled);
root.classList.toggle("lbx-ads", Boolean(settings.showAds));

// The avatar cropper (Settings > Avatar) measures the page in screen pixels and places the image
// in CSS pixels, so under the zoom the image landed off its circle. The zoom is off from the
// moment a file reaches the uploader (capture phase: before the cropper starts) until the crop
// step closes (saved or cancelled).
let cropping = false;
function onUploaderFile(e) {
  if (cropping || !(e.target instanceof Element) || !e.target.closest(".media-uploader")) return;
  cropping = true;
  applyZoom();
  // A file that never opens the crop step (a wrong type) gives the zoom back after 10 seconds.
  let seen = false;
  let ticks = 0;
  const timer = setInterval(() => {
    const crop = document.querySelector(".media-uploader-state.-crop");
    const open = Boolean(crop && crop.getClientRects().length);
    seen = seen || open;
    ticks += 1;
    if (open || (!seen && ticks < 20)) return;
    clearInterval(timer);
    cropping = false;
    applyZoom();
  }, 500);
}
document.addEventListener("change", onUploaderFile, true);
document.addEventListener("drop", onUploaderFile, true);

// The site is a fixed 950px column; on a big monitor it is scaled up like browser zoom would,
// one step per 5%, from 1440px wide and up to 1.75x.
function applyZoom() {
  if (!settings.enabled || !settings.autoScale || cropping) {
    root.style.removeProperty("--lbx-zoom");
    return;
  }
  const raw = window.innerWidth / 1440;
  const zoom = Math.min(1.75, Math.max(1, Math.round(raw * 20) / 20));
  root.style.setProperty("--lbx-zoom", String(zoom));
}

// The aura: the film's backdrop (or its poster when there is none), blurred behind the page.
// Called again after a delay: a backdrop that arrives late replaces a poster aura made earlier.
function addAura() {
  let url = null;
  let fromBackdrop = false;
  const backdrop = document.querySelector(".backdropimage");
  if (backdrop) {
    const bg = getComputedStyle(backdrop).backgroundImage;
    const m = bg && bg.match(/url\((?:"([^"]*)"|'([^']*)'|([^)]*))\)/);
    if (m) {
      url = m[1] || m[2] || m[3];
      fromBackdrop = true;
    }
  }
  if (!url && document.body.classList.contains("film")) {
    const img = document.querySelector("#js-poster-col .film-poster img");
    if (img && img.currentSrc) url = img.currentSrc;
  }
  if (!url) return;
  let aura = document.querySelector(".lbx-aura");
  if (aura && (aura.dataset.source === "backdrop" || !fromBackdrop)) return;
  if (!aura) {
    aura = document.createElement("div");
    aura.className = "lbx-aura";
    aura.setAttribute("aria-hidden", "true");
    document.body.prepend(aura);
  }
  aura.dataset.source = fromBackdrop ? "backdrop" : "poster";
  aura.style.backgroundImage = `url("${url}")`;
}

// "/" focuses the search box, like most sites do.
function onKey(e) {
  if (!settings.enabled) return;
  if (e.key !== "/" || e.ctrlKey || e.metaKey || e.altKey) return;
  const t = e.target;
  if (t && (t.isContentEditable || /^(INPUT|TEXTAREA|SELECT)$/.test(t.tagName))) return;
  const search = document.querySelector("#search-q");
  if (!search) return;
  e.preventDefault();
  const header = document.querySelector("#header");
  if (header) header.classList.add("-searchopen");
  search.focus();
}

chrome.storage.sync.get(DEFAULTS, (stored) => {
  settings = { ...DEFAULTS, ...stored };
  applySettings();
});

chrome.storage.onChanged.addListener((changes, area) => {
  if (area !== "sync") return;
  for (const [key, { newValue }] of Object.entries(changes)) {
    if (key in DEFAULTS) settings[key] = newValue === undefined ? DEFAULTS[key] : newValue;
  }
  applySettings();
});

window.addEventListener("resize", applyZoom, { passive: true });
document.addEventListener("keydown", onKey);

// The backdrop image arrives after load on some pages, sometimes seconds later: check once a
// second for 15 seconds, and stop as soon as the aura holds the backdrop.
function onReady() {
  addAura();
  startStreaming();
  startUiExtras();
  let tries = 0;
  const retry = () => {
    const aura = document.querySelector(".lbx-aura");
    if ((aura && aura.dataset.source === "backdrop") || ++tries > 15) return;
    addAura();
    setTimeout(retry, 1000);
  };
  setTimeout(retry, 1000);
}


// ---------- Streaming in Portugal (data from JustWatch, through TMDB) ----------
// The film page's "Where to watch" panel is filtered to Portugal with the user's services on top,
// by classes and CSS order on Letterboxd's own nodes (no node moves, no request). Posters in grids
// get a small badge per service the user has, from the worker's TMDB calls (cached per film).

const TMDB_IMG = "https://image.tmdb.org/t/p/w92";
const badgeState = new WeakMap(); // poster element -> slug it was queued for
let noKey = false;
let observerTimer = 0;

function myServices() {
  return new Set((Array.isArray(settings.myServices) ? settings.myServices : []).map(Number));
}

// Letterboxd's service slug (p#source-<slug>) to the JustWatch provider id TMDB also uses,
// read from the panels' click payloads on 03/12/26.
const SLUG_IDS = {
  netflix: 8, "amazon-prime-video": 119, "disney-plus": 337, max: 1899, "hbo-max": 1899,
  "apple-tv-plus": 350, "apple-tv": 350, "apple-itunes": 2, "amazon-video": 10, amazon: 10,
  "google-play-movies": 3, "rakuten-tv": 35, youtube: 192, "youtube-premium": 188,
  skyshowtime: 1773, filmin: 63, "filmin-plus": 64, mubi: 11, "rtp-play": 452, rtpplay: 452,
  "opto-sic": 1900, crunchyroll: 283, plex: 538,
};
const normName = (s) => String(s || "").toLowerCase().replace(/[^a-z0-9]+/g, "");
let catalogIds = new Map(); // normalised provider name -> id, from the worker's cached catalog
function loadCatalogIds(catalog) {
  catalogIds = new Map(((catalog && catalog.list) || []).map((p) => [normName(p.name), p.id]));
  filterWatchPanel();
}
try {
  chrome.storage.local.get("catalog", ({ catalog }) => loadCatalogIds(catalog));
  // The catalog appears once a key is saved: the name fallback picks it up without a reload.
  chrome.storage.onChanged.addListener((changes, area) => {
    if (area === "local" && changes.catalog) loadCatalogIds(changes.catalog.newValue);
  });
} catch {}

// The id comes from JustWatch's click payload in the link (?cx=, base64 JSON). Helium's built-in
// uBlock rewrites those links to the service's own URL, so the slug and then the shown name
// (JustWatch's provider name, the same one TMDB uses) are the fallbacks.
function providerIdOf(service) {
  for (const a of service.querySelectorAll("a[href*='cx=']")) {
    try {
      let cx = new URL(a.href).searchParams.get("cx") || "";
      cx = cx.replace(/-/g, "+").replace(/_/g, "/");
      while (cx.length % 4) cx += "=";
      const data = JSON.parse(atob(cx)).data;
      for (const d of data || []) if (d && d.data && d.data.providerId) return Number(d.data.providerId);
    } catch {}
  }
  const slug = (service.id || "").replace(/^source-/, "");
  if (SLUG_IDS[slug]) return SLUG_IDS[slug];
  return catalogIds.get(normName(service.querySelector(".name")?.textContent)) || 0;
}

function filterWatchPanel() {
  const services = document.querySelector("#watch section.services");
  if (!services) return;
  const watch = services.closest("#watch");
  const on = settings.enabled && settings.ptPanel;
  watch.classList.toggle("lbx-pt", Boolean(on));
  if (!on) return;
  const mine = myServices();
  let shown = 0;
  for (const p of services.querySelectorAll("p.service:not(.js-expand-services):not(.lbx-none)")) {
    const locale = (p.querySelector(".locale")?.textContent || "").trim().toUpperCase();
    const here = locale === "PT";
    p.classList.toggle("lbx-away", !here);
    p.classList.toggle("lbx-mine", here && mine.has(providerIdOf(p)));
    if (here) shown++;
  }
  let none = services.querySelector(".lbx-none");
  if (!shown && !none) {
    none = document.createElement("p");
    none.className = "service lbx-none";
    none.textContent = "Não está em nenhum serviço em Portugal.";
    services.append(none);
  }
  if (none) none.hidden = shown > 0;
}

// "Obsession (2025)" -> { name: "Obsession", year: 2025 }
function splitName(full) {
  const m = String(full || "").match(/^(.*)\s\((\d{4})\)$/);
  return m ? { name: m[1], year: Number(m[2]) } : { name: String(full || ""), year: 0 };
}

function send(msg) {
  return new Promise((resolve) => {
    try {
      chrome.runtime.sendMessage(msg, (res) => {
        if (chrome.runtime.lastError) resolve({ error: chrome.runtime.lastError.message });
        else resolve(res || {});
      });
    } catch (e) {
      // "Extension context invalidated": the extension was reloaded under this tab.
      resolve({ error: String(e && e.message) });
    }
  });
}

// The badge goes on the server-rendered <li> (or the poster's parent), never inside the React root.
function posterHost(el) {
  return el.closest("li") || el.parentElement;
}

function paintBadge(el, providers) {
  const host = posterHost(el);
  if (!host) return;
  host.querySelector(":scope > .lbx-stream")?.remove();
  const mine = myServices();
  const list = providers.filter((p) => mine.has(Number(p.id))).slice(0, 3);
  if (!list.length) return;
  const box = document.createElement("div");
  box.className = "lbx-stream";
  box.title = "Onde ver em Portugal (JustWatch): " + list.map((p) => p.name).join(", ");
  for (const p of list) {
    const img = document.createElement("img");
    img.src = TMDB_IMG + p.logo;
    img.alt = p.name;
    img.loading = "lazy";
    box.append(img);
  }
  host.classList.add("lbx-stream-host");
  host.append(box);
  showCredit();
}

function showCredit() {
  if (document.querySelector(".lbx-jw-credit")) return;
  const credit = document.createElement("a");
  credit.className = "lbx-jw-credit";
  credit.href = "https://www.justwatch.com/pt";
  credit.target = "_blank";
  credit.rel = "noopener";
  credit.textContent = "Onde ver: dados da JustWatch";
  document.body.append(credit);
}

function clearBadges() {
  document.querySelectorAll(".lbx-stream, .lbx-jw-credit").forEach((n) => n.remove());
  document.querySelectorAll(".lbx-stream-host").forEach((n) => n.classList.remove("lbx-stream-host"));
}

// Only posters near the screen are asked for, so a long list costs what is actually seen.
const pending = new Map(); // slug -> [elements]
let flushTimer = 0;
const seenPosters = new IntersectionObserver(
  (entries) => {
    for (const e of entries) {
      if (!e.isIntersecting) continue;
      seenPosters.unobserve(e.target);
      queuePoster(e.target);
    }
  },
  { rootMargin: "600px 0px" }
);

function queuePoster(el) {
  const slug = el.dataset.itemSlug;
  if (!slug) return;
  if (!pending.has(slug)) pending.set(slug, []);
  pending.get(slug).push(el);
  clearTimeout(flushTimer);
  flushTimer = setTimeout(flushPosters, 150);
}

async function flushPosters() {
  const batch = new Map(pending);
  pending.clear();
  if (!batch.size) return;
  const films = [...batch].map(([slug, els]) => ({ slug, ...splitName(els[0].dataset.itemName) }));
  const res = await send({ type: "streaming", films });
  if (res.error === "no-key" || res.error === "bad-key") {
    noKey = true;
    return;
  }
  for (const r of res.results || []) {
    if (r.error === "no-key" || r.error === "bad-key") noKey = true;
    for (const el of batch.get(r.slug) || []) if (el.isConnected) paintBadge(el, r.providers || []);
  }
}

function scanPosters() {
  if (!settings.enabled || !settings.posterBadges || noKey || !myServices().size) return;
  for (const el of document.querySelectorAll("[data-component-class='LazyPoster'][data-item-slug]")) {
    if (badgeState.get(el) === el.dataset.itemSlug) continue;
    badgeState.set(el, el.dataset.itemSlug);
    seenPosters.observe(el);
  }
}

// A film page knows its real TMDB id: tell the worker, so grids never rely on a search for it.
function reportFilmId() {
  const body = document.body;
  const slug = (location.pathname.match(/^\/film\/([^/]+)\//) || [])[1];
  if (!slug || !body || !body.dataset.tmdbId) return;
  send({ type: "film-id", slug, tmdbId: body.dataset.tmdbId, tmdbType: body.dataset.tmdbType });
}

// Called on load, on every setting change and when the page adds nodes (the watch panel arrives
// later through its own request; lists load posters as they scroll).
function refreshStreaming(settingsChanged) {
  if (!document.body) return;
  if (settingsChanged) {
    noKey = false;
    clearBadges();
    for (const el of document.querySelectorAll("[data-item-slug]")) {
      badgeState.delete(el);
      seenPosters.unobserve(el);
    }
  }
  filterWatchPanel();
  scanPosters();
}

let streamingStarted = false;
function startStreaming() {
  if (streamingStarted) return;
  streamingStarted = true;
  reportFilmId();
  refreshStreaming(false);
  new MutationObserver(() => {
    clearTimeout(observerTimer);
    observerTimer = setTimeout(() => refreshStreaming(false), 200);
  }).observe(document.body, { childList: true, subtree: true });
}

// ---------- Header extras: the scrolled state and a Watchlist link ----------

function onScroll() {
  root.classList.toggle("lbx-scrolled", window.scrollY > 8);
}

// Letterboxd's own placeholder is kept in a data attribute and put back when the look is off.
function setPlaceholder(input, text) {
  if (!input) return;
  if (!("lbxPlaceholder" in input.dataset)) {
    const original = input.getAttribute("placeholder");
    input.dataset.lbxPlaceholder = original === null ? "\u0000none" : original;
  }
  const original = input.dataset.lbxPlaceholder;
  if (settings.enabled) input.placeholder = text;
  else if (original === "\u0000none") input.removeAttribute("placeholder");
  else input.placeholder = original;
}

// Our own link in the bar (never inside Letterboxd's React nav): the signed-in user's watchlist.
function addHeaderLinks() {
  const bar = document.querySelector("#header > section");
  if (!bar) return;
  const pt = settings.enabled && settings.ptBR;
  setPlaceholder(document.getElementById("search-q"), pt ? "Buscar" : "Search");
  setPlaceholder(document.getElementById("frm-film-search"), pt ? "Buscar um filme…" : "Find a film…");
  const existing = bar.querySelector(":scope > .lbx-navlink");
  if (!settings.enabled) {
    existing?.remove();
    return;
  }
  if (existing) return;
  const watchlist = document.querySelector("#header .nav-account .subnav a[href$='/watchlist/']");
  if (!watchlist) return;
  const link = document.createElement("a");
  link.className = "lbx-navlink";
  link.href = watchlist.getAttribute("href");
  link.textContent = "Watchlist";
  if (location.pathname.toLowerCase().startsWith(link.getAttribute("href").toLowerCase())) link.classList.add("-current");
  bar.append(link);
}

// ---------- Portuguese (Brazil) for Letterboxd's interface ----------
// Only whole text nodes that exactly match an interface string are replaced, and never inside
// what people wrote or what names a film, list or person: reviews, titles, names, inputs.

const PT = {
  // Header and account menu
  Activity: "Atividade", Films: "Filmes", Lists: "Listas", Members: "Membros", Journal: "Jornal",
  Log: "Registrar", "Sign in": "Entrar", "Create account": "Criar conta", "Sign In": "Entrar",
  Home: "Início", Profile: "Perfil", Diary: "Diário", Reviews: "Críticas", Likes: "Curtidas",
  Network: "Rede", "Video Store rentals": "Aluguéis da Video Store", Settings: "Configurações",
  Subscriptions: "Assinaturas", "Sign Out": "Sair", Following: "Seguindo", Followers: "Seguidores",
  // Home
  "New from friends": "Novidades dos amigos", "All activity": "Toda a atividade",
  "Popular on Letterboxd": "Populares no Letterboxd", More: "Mais", "Latest News": "Últimas notícias",
  "Popular reviews this week": "Críticas populares da semana", "Popular lists": "Listas populares",
  "Welcome back, ": "Bem-vindo de volta, ",
  ". Here’s what your friends have been watching…": ". Veja o que teus amigos andam assistindo…",
  "Like review": "Curtir crítica", "Liked review": "Crítica curtida", "READ MORE": "LER MAIS",
  // Films
  "Browse by": "Explorar por", Year: "Ano", Rating: "Nota", Popular: "Populares", Genre: "Gênero",
  Service: "Serviço", Other: "Outros", "Find a film": "Buscar filme",
  "Popular films this week": "Filmes populares da semana", "Just Reviewed…": "Avaliados agora…",
  "Crew picks": "Escolhas da equipe", "Popular Reviewers": "Críticos populares",
  "Can’t find a film?": "Não achou um filme?", Decade: "Década", "Sort by": "Ordenar por",
  "Film Popularity": "Popularidade", Next: "Próxima", Previous: "Anterior", Newer: "Mais recentes",
  Older: "Mais antigos", "Show all": "Mostrar tudo", "Show All…": "Mostrar tudo…",
  // Film page
  "Where to watch": "Onde assistir", "All services…": "Todos os serviços…", Play: "Assistir",
  Rent: "Alugar", Buy: "Comprar", Disc: "Disco", PLAY: "ASSISTIR", RENT: "ALUGAR", BUY: "COMPRAR",
  DISC: "DISCO", Cast: "Elenco", Crew: "Equipe", Details: "Detalhes", Genres: "Gêneros",
  Releases: "Lançamentos", Ratings: "Notas", "Popular reviews": "Críticas populares",
  "Recent reviews": "Críticas recentes", "Similar Films": "Filmes parecidos", "More at": "Mais em",
  "Directed by": "Dirigido por", Watch: "Assistir", Watched: "Visto", Like: "Curtir",
  Liked: "Curtido", Rate: "Avaliar", Rated: "Avaliado", "Review or log…": "Criticar ou registrar…",
  "Add to lists…": "Adicionar a listas…", Share: "Compartilhar", "Your activity": "Tua atividade",
  "Reviews from friends": "Críticas dos amigos", "Activity from friends": "Atividade dos amigos",
  "Mentioned by": "Mencionado por", Studios: "Estúdios", Country: "País", Countries: "Países",
  Language: "Idioma", "Primary Language": "Idioma original", "Spoken Languages": "Idiomas falados",
  "Alternative Titles": "Títulos alternativos", Theatrical: "Cinema", Digital: "Digital",
  Physical: "Mídia física", TV: "TV", Director: "Direção", Producer: "Produção", Writer: "Roteiro",
  Editor: "Montagem", Cinematography: "Fotografia", Composer: "Trilha sonora",
  // Footer and misc
  About: "Sobre", News: "Notícias", Help: "Ajuda", Terms: "Termos", Privacy: "Privacidade",
  Contact: "Contato", "Load more": "Carregar mais", Cancel: "Cancelar", Save: "Salvar",
  Sections: "Seções", "Show your activity": "Mostrar tua atividade", Synopsis: "Sinopse",
  "Report this page": "Denunciar esta página", "Rating Distribution": "Distribuição das notas", Close: "Fechar", Delete: "Apagar", Edit: "Editar", Follow: "Seguir", Unfollow: "Deixar de seguir",
};
const PT_PATTERNS = [
  [/^Show (\d+) more$/, "Mostrar mais $1"],
  [/^([\d.,]+[KM]?) likes?$/, "$1 curtidas"],
  [/^(\d+) mins?$/, "$1 min"],
  [/^([\d.,]+[KM]?) fans$/, "$1 fãs"],
  [/^There are ([\d,.]+) films\.$/, "Há $1 filmes."],
  [/^([\d,.]+) films watched$/, "$1 filmes vistos"],
];
const PT_SKIP =
  "script, style, textarea, input, select, [contenteditable], .body-text, .review, .collapsible-text, " +
  ".frame-title, .headline-1, .title-1, .film-title-wrapper, " +
  ".displayname, .person-display-name, .list-title, .text-sluglist, .cast-list, .tag, .lbx-stream, .lbx-none";
const translated = new Map(); // text node -> its English original, to undo when switched off

function translateFrom(text) {
  const raw = text;
  const trimmed = raw.trim();
  if (!trimmed || trimmed.length > 80) return null;
  let out = PT[trimmed] ?? PT[raw];
  if (out === undefined) {
    for (const [re, to] of PT_PATTERNS) if (re.test(trimmed)) {
      out = trimmed.replace(re, to);
      break;
    }
  }
  if (out === undefined) return null;
  return PT[raw] !== undefined ? out : raw.replace(trimmed, out);
}

// A link straight to a film, a list or someone's review shows a title: never translated. Deeper
// links (/film/x/crew/, /film/x/ratings/) are the page's own tabs and headings.
// Tested on the link's path (no ?query or #hash, absolute or relative); a numbered review
// (/user/film/slug/2/) is a title link too.
const TITLE_LINK = /^(\/[^/]+)?\/(film|list)\/[^/]+(\/\d+)?\/?$/;
function inTitleLink(el) {
  const a = el.closest("a[href]");
  return Boolean(a && a.hostname === location.hostname && TITLE_LINK.test(a.pathname));
}

function translateNode(node) {
  const parent = node.parentElement;
  if (!parent || parent.closest(PT_SKIP) || inTitleLink(parent)) return;
  const to = translateFrom(node.nodeValue);
  if (to === null || to === node.nodeValue) return;
  translated.set(node, node.nodeValue);
  node.nodeValue = to;
}

function translateTree(rootNode) {
  if (!settings.enabled || !settings.ptBR || !rootNode) return;
  if (rootNode.nodeType === Node.TEXT_NODE) return translateNode(rootNode);
  if (rootNode.nodeType !== Node.ELEMENT_NODE) return;
  const walker = document.createTreeWalker(rootNode, NodeFilter.SHOW_TEXT);
  for (let n = walker.nextNode(); n; n = walker.nextNode()) translateNode(n);
}

function untranslateAll() {
  for (const [node, original] of translated) if (node.isConnected) node.nodeValue = original;
  translated.clear();
}

function applyLanguage() {
  if (settings.enabled && settings.ptBR) {
    document.documentElement.lang = "pt-BR";
    translateTree(document.body);
  } else {
    untranslateAll();
  }
}

// New nodes and text that React rewrites are translated in the observer's callback, before the
// browser paints them, so English never flashes.
let languageObserver = null;
function startLanguage() {
  if (languageObserver) return;
  languageObserver = new MutationObserver((records) => {
    if (!settings.enabled || !settings.ptBR) return;
    for (const r of records) {
      if (r.type === "characterData") translateNode(r.target);
      else for (const n of r.addedNodes) translateTree(n);
    }
  });
  languageObserver.observe(document.body, { childList: true, subtree: true, characterData: true });
  applyLanguage();
}

function startUiExtras() {
  onScroll();
  window.addEventListener("scroll", onScroll, { passive: true });
  addHeaderLinks();
  startLanguage();
}

// Last, so every declaration above exists when a page that is already parsed calls onReady.
if (document.readyState === "loading") {
  document.addEventListener("DOMContentLoaded", onReady, { once: true });
} else {
  onReady();
}

applyZoom();
