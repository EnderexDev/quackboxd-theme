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
// The Android app's app-details.js reads the same panel for its search and ids it with this rule.
self.lbxProviderIdOf = providerIdOf;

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

// With a gap between the two thresholds, a scroll that settles near the top never flips the
// class back and forth (the bar's look changes, its height never does: theme.css).
function onScroll() {
  const y = window.scrollY;
  const on = root.classList.contains("lbx-scrolled");
  if (!on && y > 24) root.classList.add("lbx-scrolled");
  else if (on && y < 4) root.classList.remove("lbx-scrolled");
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
  // The Activity icon's tooltip (Letterboxd's twipsy reads data-original-title when it opens).
  const activity = document.querySelector("#header li.main-nav-activity > a");
  if (activity) {
    if (!("lbxTitle" in activity.dataset)) activity.dataset.lbxTitle = activity.getAttribute("data-original-title") || "Activity";
    activity.setAttribute("data-original-title", settings.enabled ? (pt ? "Atividade" : "Activity") : activity.dataset.lbxTitle);
  }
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
  "Start a new list…": "Criar nova lista…", "Start a new list...": "Criar nova lista…",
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
  // A poster's dots menu
  "Review or log film…": "Criticar ou registrar…", "Add to watchlist": "Adicionar à watchlist",
  "Remove from watchlist": "Tirar da watchlist", "Show in lists": "Ver em listas",
  // Its other states, from Letterboxd's own menu code (a film already logged, a draft, a
  // private note, a poster inside one of his lists, a Patron's image picker)
  "Review or log film again…": "Criticar ou registrar de novo…", "Log film again…": "Registrar de novo…",
  "Review or log again…": "Criticar ou registrar de novo…", "Log again…": "Registrar de novo…",
  "Log again": "Registrar de novo", "Edit draft entry…": "Editar rascunho…",
  "Edit review…": "Editar crítica…", "Add a review…": "Adicionar crítica…",
  "Show draft entries": "Ver rascunhos", "Checking for draft entries…": "Procurando rascunhos…",
  "Checking for previous log entries…": "Procurando registros anteriores…",
  "Checking for private note…": "Procurando nota privada…", "Edit private note…": "Editar nota privada…",
  "Add private note…": "Adicionar nota privada…", "Remove from this list": "Tirar desta lista",
  "Change poster…": "Trocar pôster…", "Change backdrop…": "Trocar fundo…",
  "Backstage analytics": "Estatísticas do Backstage",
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
  // Search results
  "Show results for": "Mostrar resultados de", "Show more results": "Mostrar mais resultados",
  "Advanced search help": "Ajuda da busca avançada", "…more": "…mais", "Star of": "Atuou em",
  // Home, lists, stories
  "Welcome back,": "Bem-vindo de volta,",
  "Here’s what your friends have been watching…": "Veja o que teus amigos andam assistindo…",
  "Recent Stories": "Matérias recentes", "All HQs": "Todos os HQs", "Read Story": "Ler matéria",
  "Recent Showdowns": "Showdowns recentes", "In progress": "Em andamento", "Recent News": "Notícias recentes",
  "Collect, curate, and share.": "Colecione, organize e compartilhe.",
  "Lists are the perfect way to group films.": "Listas são o jeito perfeito de agrupar filmes.",
  "Created by": "Criada por", "Recently liked": "Curtidas recentemente", "Crew lists": "Listas da equipe",
  "Popular Lists": "Listas populares", "Like this list?": "Curtiu esta lista?",
  "Clone this list": "Clonar esta lista", Stats: "Estatísticas", Tagged: "Tags",
  "You’ve watched": "Tu viu", "List Order": "Ordem da lista", Prev: "Anterior",
  "films watched": "filmes vistos", "Edit Profile": "Editar perfil", "Recent activity": "Atividade recente",
  // Diary and watchlist
  "Visibility Filters": "Filtros de visibilidade", "Watched Date": "Data em que viu",
  "Diary Year": "Ano do diário", "Edit this entry": "Editar este registro",
  "Make this list private": "Tornar esta lista privada", "Import to watchlist…": "Importar para a watchlist…",
  "How to add": "Como adicionar", "Add a Title": "Adicionar um título",
  // Film page
  "Show All": "Mostrar tudo", "Related Films": "Filmes relacionados", "Powered by": "Fornecido por",
  "Watch now": "Assistir agora", "Read post": "Ler post", "View Profiles": "Ver perfis",
  "Releases by Date": "Lançamentos por data", "Theatrical limited": "Cinema (limitado)", Themes: "Temas",
  "Copy URL to Clipboard": "Copiar link", "Tweet a link": "Postar o link no X",
  "Share to Facebook": "Compartilhar no Facebook", "Remove Ads": "Remover anúncios",
  // Log and review form
  "I watched…": "Eu vi…", "Add to your films…": "Adicionar aos teus filmes…",
  "Edit diary entry": "Editar registro do diário", "Watched on": "Visto em",
  "I’ve watched this before": "Já vi antes", "Contains spoilers": "Contém spoilers",
  "Add to your diary?": "Adicionar ao diário?",
  // Footer
  "Year in Review": "Retrospectiva do ano", Gifts: "Presentes", "Mobile site": "Site para celular",
  "Manage cookies": "Gerenciar cookies", "Privacy notice": "Aviso de privacidade",
  "Terms of use": "Termos de uso", "Film data": "Dados dos filmes",
  "© Letterboxd Limited. Made by": "© Letterboxd Limited. Feito por",
  "in Aotearoa New Zealand.": "em Aotearoa, Nova Zelândia.",
  // Profile
  "Favorite films": "Filmes favoritos", "Don’t forget to select your": "Não esquece de escolher teus",
  "Recent likes": "Curtidas recentes", "Recent lists": "Listas recentes", "This year": "Este ano",
  "Copy profile link": "Copiar link do perfil", "Show QR code": "Mostrar QR code",
  "Gift an upgrade": "Presentear com upgrade", "Add to Close Friends": "Adicionar aos Amigos Próximos",
  "Remove from Close Friends": "Remover dos Amigos Próximos",
  "Allow member to see content you": "Permitir que o membro veja o conteúdo que tu",
  "share with this select group": "compartilha com este grupo seleto",
  "Block this member": "Bloquear este membro", "This member is blocked": "Este membro está bloqueado",
  "Report this member": "Denunciar este membro", Blocked: "Bloqueado",
  // Profile tabs: diary, reviews, watchlist, lists, tags, network, stats
  "Previous Year": "Ano anterior", "Next Year": "Próximo ano",
  "No reviews yet": "Nenhuma crítica ainda", "Add one?": "Quer escrever uma?",
  "No titles yet": "Nenhum título ainda", "Export watchlist": "Exportar watchlist",
  "Clear watchlist": "Limpar watchlist", "No lists yet": "Nenhuma lista ainda",
  // The watchlist's "How to add" box, split around an icon and a link
  "Add titles you want to see to your watchlist from the": "Adicione à tua watchlist os títulos que tu quer ver pelo",
  "icon on each title poster, or click the Watchlist icon in the actions panel on a title or review page. Use the button above to import titles to your watchlist using our":
    "de cada pôster, ou clique no ícone Watchlist no painel de ações de um título ou crítica. Use o botão acima para importar títulos para a tua watchlist no nosso",
  "import format": "formato de importação",
  ", up to a maximum of 1,900 titles per file.": ", com até 1.900 títulos por arquivo.",
  "Search title…": "Buscar título…",
  "No lists yet.": "Nenhuma lista ainda.", "Your Lists": "Tuas listas", "Shared with You": "Compartilhadas contigo",
  "Hide cloned lists": "Ocultar listas clonadas", "List Tags": "Tags de listas",
  "You Know": "Que tu conhece", "You have no followers.": "Tu ainda não tem seguidores.",
  "You aren’t following anyone.": "Tu ainda não segue ninguém.",
  "Stats are only available for Letterboxd Pro and Patron subscribers.":
    "As estatísticas são só para assinantes do Letterboxd Pro e Patron.",
  // Activity
  "Load older activity": "Carregar atividade mais antiga", "End of recent activity": "Fim da atividade recente",
  "Activity filters": "Filtros de atividade", "Include your activity": "Incluir tua atividade",
  "Include incoming activity": "Incluir atividade recebida", "No recent activity": "Nenhuma atividade recente",
  // Film page
  Studio: "Estúdio", "This review may contain spoilers.": "Esta crítica pode conter spoilers.",
  "I can handle the truth.": "Aguento a verdade.",
  "There is no review for this diary entry.": "Este registro do diário não tem crítica.",
  "Add a review?": "Escrever uma?",
  "Edit entry or add review…": "Editar registro ou escrever crítica…",
  "Activity from": "Atividade dos", "Your friends": "Teus amigos", Everyone: "Todos",
  "Everyone’s Ratings": "Notas de todos", "Activity for film": "Atividade no filme", Fans: "Fãs",
  "A fan is a member with this film as one of their four favorites.":
    "Fã é quem tem este filme entre os quatro favoritos do perfil.",
  Nanogenres: "Nanogêneros", "Browse all similar films": "Ver todos os filmes parecidos",
  "Everyone who has watched": "Todos que viram", "Everyone who has rated": "Todos que avaliaram",
  "Reviews of": "Críticas de", "Lists that include": "Listas com", "Likes for": "Curtidas de",
  "Fans of": "Fãs de", "Similar films for": "Filmes parecidos com",
  "Your friends’ activity": "Atividade dos teus amigos",
  "Your friends’ activity by rating": "Atividade dos teus amigos por nota",
  "Everyone’s activity": "Atividade de todos", "Your reviews": "Tuas críticas",
  "Your liked reviews": "Críticas que tu curtiu", "Your friends’ reviews": "Críticas dos teus amigos",
  "Everyone’s reviews": "Críticas de todos", "Your lists": "Tuas listas",
  "Your liked lists": "Listas que tu curtiu", "Your friends’ lists": "Listas dos teus amigos",
  "Lists shared with you": "Listas compartilhadas contigo", "Everyone’s lists": "Listas de todos",
  "Your friends’ likes": "Curtidas dos teus amigos", "Everyone’s likes": "Curtidas de todos",
  // A review and its comments
  "Notify me": "Me avisar", "Block or Report": "Bloquear ou denunciar", "Review by": "Crítica de",
  "liked these reviews": "curtiu estas críticas", "Comments": "Comentários",
  "Report this review": "Denunciar esta crítica", "Report this comment": "Denunciar este comentário",
  "Add film to lists…": "Adicionar filme a listas…", "Share this review": "Compartilhar esta crítica",
  "Share this page": "Compartilhar esta página",
  "Only people the author follows may reply.": "Só quem o autor segue pode responder.",
  "The author has removed this comment.": "O autor removeu este comentário.",
  "Show previous": "Mostrar anteriores", "Report this list": "Denunciar esta lista", "List by": "Lista de",
  // A new list
  "New List": "Nova lista", "Edit List": "Editar lista", "List details": "Detalhes da lista",
  "Who can view": "Quem pode ver", "Ranked list": "Lista ranqueada",
  "Show position for each film.": "Mostrar a posição de cada filme.", Description: "Descrição",
  "Show supported HTML": "Mostrar o HTML aceito", "Add titles": "Adicionar títulos", Add: "Adicionar",
  Import: "Importar", "Detail View": "Visão detalhada", "Poster View": "Visão de pôsteres",
  "List entries": "Itens da lista", "Your list is empty": "Tua lista está vazia", "Add note": "Adicionar nota",
  Name: "Nome", "Get started by": "Comece", "adding titles": "adicionando títulos",
  "Only public lists appear on your profile for others": "Só as listas públicas aparecem no teu perfil para os outros",
  "Find by name…": "Buscar por nome…", "List editor display mode": "Modo de exibição da lista",
  "Import titles using our CSV format (or exports from IMDb)": "Importar títulos no nosso formato CSV (ou exportações do IMDb)",
  // Members and lists
  "Featured Members": "Membros em destaque", "Popular this week": "Populares da semana",
  "View more": "Ver mais", "HQ Members": "Membros HQ", "You Follow": "Quem tu segue",
  "Popular Members": "Membros populares", "Learn more about HQ": "Saiba mais sobre o HQ",
  "Featured lists": "Listas em destaque",
  "Our HQ tier is for studios, distributors, festivals, theaters, podcasts and film-related organizations. Follow the accounts below to receive their updates in your activity feed.":
    "O HQ é para estúdios, distribuidoras, festivais, cinemas, podcasts e organizações ligadas ao cinema. Siga as contas abaixo para ver as novidades delas na tua atividade.",
  [`Film lovers, critics and friends ${String.fromCharCode(8212)} find popular members.`]:
    "Cinéfilos, críticos e amigos: encontre membros populares.",
  // Search
  "There were no matches for your search term.": "Nenhum resultado para a busca.",
  // Journal
  "Toggle Journal Navigation": "Mostrar navegação do Jornal", "All Sections": "Todas as seções",
  "Latest Episode": "Último episódio", Archive: "Arquivo", Episodes: "Episódios",
  Transcripts: "Transcrições", "Older articles": "Artigos mais antigos", "All articles": "Todos os artigos",
  "Read more": "Ler mais", "Search Letterboxd Journal:": "Buscar no Jornal do Letterboxd:", "Search…": "Buscar…",
  "Favorites from the Letterboxd archive.": "Favoritos do arquivo do Letterboxd.",
  "Another look at films with lasting or growing cultural influence.":
    "Um novo olhar sobre filmes de influência cultural duradoura ou crescente.",
  "Conversations with people who make movies.": "Conversas com quem faz cinema.",
  "Film news, previews, themes and trends.": "Notícias, prévias, temas e tendências do cinema.",
  "Member interviews, data dives, official top lists and other cool stats.":
    "Entrevistas com membros, mergulhos nos dados, listas oficiais e outras estatísticas.",
  "Our spotlight on restorations, reissues and repertory screenings.":
    "Nosso destaque para restaurações, relançamentos e sessões de repertório.",
  "Taking you behind the scenes into the world of film.": "Os bastidores do mundo do cinema.",
  "The inside word on Letterboxd features and upgrades.": "Novidades sobre recursos e atualizações do Letterboxd.",
  "Our annual (and mid-year) look back at the films that resonated the most.":
    "Nossa retrospectiva anual (e de meio de ano) dos filmes que mais marcaram.",
  // The privacy banner on every page
  "Allow optional third-party analytics?": "Permitir analytics opcionais de terceiros?",
  "Your choice applies only to this browser. Advertising privacy choices are managed separately and do not remove ads for free members or visitors. You can change this anytime in":
    "Tua escolha vale só para este navegador. As escolhas de privacidade de publicidade ficam à parte e não tiram os anúncios de membros gratuitos nem de visitantes. Tu pode mudar isso quando quiser em",
  "Your Privacy Choices": "Tuas escolhas de privacidade", "Allow third-party analytics": "Permitir analytics de terceiros",
  Reject: "Recusar", "Manage Preferences": "Gerenciar preferências",
  // The log form and its film search
  "Name of Film": "Nome do filme", "Or add": "Ou adicione",
  "A moderator has locked spoilers for this review": "Um moderador marcou spoilers nesta crítica",
  "Select your preferred": "Escolha teu", Reset: "Restaurar", "Follows you": "Te segue",
  // The "remove ads" pitch (a modal), split around two links
  "Upgrade to remove ads": "Assine para tirar os anúncios", "Learn more about Pro": "Saiba mais sobre o Pro",
  "Letterboxd is an independent service created by a small team, and we rely mostly on the support of our members to maintain our site and apps. Please consider upgrading to a":
    "O Letterboxd é um serviço independente, feito por uma equipe pequena, e se mantém principalmente com o apoio dos membros. Considere assinar uma",
  "Pro account": "conta Pro",
  [`${String.fromCharCode(8212)}for less than a couple bucks a month, you’ll get cool additional features like all-time and annual stats pages (`]:
    ": por uns poucos dólares por mês, tu ganha recursos extras, como páginas de estatísticas do ano e de todos os tempos (",
  "), the ability to select (and filter by) your favorite streaming services, and no ads!":
    "), a escolha (e o filtro) dos teus serviços de streaming favoritos e nenhum anúncio!",
  // 404
  "Sorry, we can’t find the page you’ve requested.": "Desculpa, não achamos a página que tu pediu.",
  "Perhaps you imagined it? Please": "Será que foi imaginação? Se o problema continuar,",
  "us if the problem persists.": "com a gente.",
  // Settings
  "Primary Amazon Store:": "Loja Amazon principal:", "Secondary Amazon Store, if applicable:": "Loja Amazon secundária, se houver:",
  "Primary Apple TV Store:": "Loja Apple TV principal:", "Secondary Apple TV Store, if applicable:": "Loja Apple TV secundária, se houver:",
  // Attributes: tooltips (title, data-original-title), screen readers (aria-label), placeholders
  "Show more": "Mostrar mais", Advertisement: "Publicidade", "Related News": "Notícias relacionadas",
  "You watched this film": "Tu viu este filme", "You logged this film": "Tu registrou este filme",
  "You liked this film": "Tu curtiu este filme", "Add this film to your watchlist": "Adicionar este filme à tua watchlist",
  "Remove this film from your watchlist": "Tirar este filme da tua watchlist",
  "Watch this film": "Marcar como visto", "Like this film": "Curtir este filme",
  "Clear rating": "Limpar nota", "reset rating": "zerar nota", rating: "nota", "More...": "Mais…",
  "Return to search": "Voltar à busca", "Search for film…": "Buscar filme…", "eg. netflix": "ex.: netflix",
  "View on Amazon (affiliate link)": "Ver na Amazon (link de afiliado)",
  "Purchases via this link earn us a commission": "Compras por este link rendem uma comissão ao Letterboxd",
  "Clear input": "Limpar campo", "No rating": "Sem nota", "Edit Filters": "Editar filtros",
  "Learn more": "Saiba mais", "Grid view": "Visão em grade", "List view": "Visão em lista",
  "Read review": "Ler crítica", "Show reviews": "Ver críticas",
  "A fan is a member with this film as one of their four favorites":
    "Fã é quem tem este filme entre os quatro favoritos do perfil",
  "Search reviews and lists": "Buscar nas críticas e listas", "Toggle member actions menu": "Ações do membro",
  "Search:": "Buscar:", [`Letterboxd ${String.fromCharCode(8212)} Your life in film`]: "Letterboxd: tua vida no cinema",
  // Release notes (Letterboxd's own words; festival and event names stay)
  "Re-release with exclusive footage": "Relançamento com cenas exclusivas", "re-release": "relançamento",
  "Re-release": "Relançamento", "Re-Release": "Relançamento",
  // Signed out: the home page's hero, feature cards and mid-page pitch
  "Track films you’ve watched.": "Registre os filmes que tu viu.",
  "Save those you want to see.": "Guarde os que tu quer ver.",
  "Tell your friends what’s good.": "Conte aos amigos o que vale a pena.",
  // "Get started <long dash> it<left quote>s free!" (chars 8212 and 8216)
  [`Get started ${String.fromCharCode(8212)} it${String.fromCharCode(8216)}s free!`]: "Comece agora, é grátis!",
  "Social film diary and discovery.": "Teu diário de cinema, com amigos e descobertas.",
  "Also available on": "Também disponível para",
  "Letterboxd lets you…": "Com o Letterboxd, tu pode…",
  "Keep track of every film you’ve ever watched (or just start from the day you join)":
    "Registrar cada filme que tu já viu (ou começar a partir do dia em que entrar)",
  "Show some love for your favorite films, lists and reviews with a “like”":
    "Mostrar teu carinho pelos filmes, listas e críticas favoritos com uma “curtida”",
  "Write and share reviews, and follow friends and other members to read theirs":
    "Escrever e compartilhar críticas, e seguir amigos e outros membros para ler as deles",
  "Rate each film on a five-star scale (with halves) to record and share your reaction":
    "Dar a cada filme uma nota de cinco estrelas (com meias) para registrar e compartilhar tua reação",
  "Keep a diary of your film watching (and upgrade to": "Manter um diário do que tu assiste (e assinar o",
  "for comprehensive stats)": "para ter estatísticas completas)",
  "Compile and share lists of films on any topic and keep a watchlist of films to see":
    "Montar e compartilhar listas de filmes sobre qualquer tema e manter uma watchlist do que tu quer ver",
  "Write and share reviews. Compile your own lists. Share your life in film.":
    `Escreva críticas. Monte tuas listas. Compartilhe tua vida no${String.fromCharCode(160)}cinema.`,
  "Below are some popular reviews and lists from this week.": "Abaixo, algumas críticas e listas populares da semana.",
  // Signed out: the sign-in page, its iframe flow and the join modal
  "Sign in to Letterboxd": "Entrar no Letterboxd", "New to Letterboxd?": "Novo no Letterboxd?",
  "Create an account": "Criar uma conta", "Remember me": "Lembrar de mim", "Reset password": "Redefinir senha",
  "Reset your password or retrieve a forgotten username": "Redefina tua senha ou recupere o nome de usuário",
  "We’ve opened a new browser window for you to sign in.": "Abrimos uma nova janela do navegador para tu entrar.",
  "No window?": "A janela não abriu?", "Open window and continue": "Abrir a janela e continuar",
  "We do not support POST requests in the iframe auth flow. Try again with a GET request.":
    "O login dentro de um iframe não aceita requisições POST. Tente de novo com uma requisição GET.",
  "Join Letterboxd": "Entre no Letterboxd", "Already have a Letterboxd account?": "Já tem conta no Letterboxd?",
  "Create Account": "Criar conta", "Privacy Notice": "Aviso de privacidade",
  "I’m at least 16 years old and accept the": "Tenho pelo menos 16 anos e aceito os",
  "Send me Letterboxd newsletters, including movie news and exclusive ticket offers from our partners.":
    "Quero receber as newsletters do Letterboxd, com notícias de cinema e ofertas exclusivas de ingressos dos nossos parceiros.",
  "We won’t share your contact details with our partners for their own marketing without your consent. Unsubscribe at any time via the link in each email or in Settings.":
    "Não passamos teus contatos aos parceiros para o marketing deles sem teu consentimento. Tu pode sair quando quiser pelo link em cada e-mail ou nas Configurações.",
  "explains how we use your information.": "explica como usamos tuas informações.",
  // Signed out: a film page, /films/, /lists/ and the Journal
  "Sign in to log, rate or review": "Entre para registrar, avaliar ou criticar",
  "No likes yet": "Nenhuma curtida ainda",
  "Help keep Letterboxd up to date. Find out how to": "Ajude a manter o Letterboxd em dia. Veja como",
  "add or edit a film": "adicionar ou editar um filme", "Start your own list": "Crie tua própria lista",
  "Toggle Sections Menu": "Mostrar menu de seções", "Toggle Call Sheet Archive Menu": "Mostrar arquivo do Call Sheet",
  Masthead: "Expediente", "RSS Feed": "Feed RSS",
  "is Letterboxd’s online magazine. Our mission is to get more films, big and small, onto your watchlists, spotlight the best writing from our community, and bring you news from our crew behind the scenes. Along the way, we dig deeper into the movies we’re obsessed with, meet the people who make them, and explore the culture that surrounds them. We welcome":
    "é a revista online do Letterboxd. Nossa missão é pôr mais filmes, grandes e pequenos, nas tuas watchlists, destacar os melhores textos da nossa comunidade e trazer as novidades da nossa equipe dos bastidores. No caminho, a gente mergulha nos filmes que nos obcecam, conhece quem os faz e explora a cultura em volta deles. Aceitamos",
};

// Short words that only mean an interface string inside one part of the page, and pieces of a
// sentence Letterboxd splits across nodes, where every piece is translated or none.
// A scope is a CSS selector tested on the text's parent, or a function of it.
const MONTHS = { Jan: "jan", Feb: "fev", Mar: "mar", Apr: "abr", May: "mai", Jun: "jun", Jul: "jul",
  Aug: "ago", Sep: "set", Oct: "out", Nov: "nov", Dec: "dez" };
const onSettings = () => location.pathname.startsWith("/settings");
const onJournal = () => location.pathname.startsWith("/journal");
const onImport = () => location.pathname.startsWith("/import");
const GENRE_LINK = "a[href*='/genre/']";
const PT_SCOPED = [
  ["#search-filter", {
    All: "Tudo", "Original Lists": "Listas originais", Stories: "Matérias",
    "Cast, Crew or Studios": "Elenco, equipe ou estúdios", "Members or HQs": "Membros ou HQs",
    "Journal articles": "Artigos do Jornal", "Podcast episodes": "Episódios de podcast",
    "Full-text search": "Busca no texto",
  }],
  [".all-link, .section-heading a", { All: "Tudo" }],
  [".js-film-availability-link", { All: "Todos os", services: "serviços" }],
  // "Show <name>’s activity" on someone else's page: four nodes around the name's span, read as
  // "Atividade de <name>" (the pieces after the name go empty).
  [(p) => Boolean(p.querySelector(":scope > .shortname-width-limit")), { Show: "Atividade de", "’s": "", activity: "" }],
  ["[data-component-class=MemberActivity], .popmenu", { Show: "Mostrar", your: "tua", activity: "atividade" }],
  // The film panel joins two short labels in one row ("Log again / add review…").
  [".actions-panel, .popmenu", {
    "add review": "adicionar crítica", "edit review": "editar crítica", "edit draft": "editar rascunho",
    drafts: "rascunhos", Logged: "Registrado",
  }],
  ["a[href='/pro/']", { Go: "Seja", "to change images": "para trocar imagens", "to customize": "para personalizar", "this list": "esta lista" }],
  ["a.context", { "Review by": "Crítica de" }],
  [".crewrole", {
    Directors: "Direção", Producers: "Produção", Writers: "Roteiro", Editors: "Montagem",
    Casting: "Seleção de elenco", "Asst. Director": "Assist. de direção",
    "Assistant Director": "Assistente de direção", "Asst. Directors": "Assist. de direção",
    "Exec. Producer": "Produção executiva", "Exec. Producers": "Produção executiva",
    "Executive Producer": "Produção executiva", "Executive Producers": "Produção executiva",
    Lighting: "Iluminação", "Production Design": "Direção de arte", "Art Direction": "Direção de arte",
    "Set Decoration": "Cenografia", "Visual Effects": "Efeitos visuais",
    "Special Effects": "Efeitos especiais", Composers: "Trilha sonora", Sound: "Som",
    "Costume Design": "Figurino", Makeup: "Maquiagem", Hairstyling: "Cabelo", Stunts: "Dublês",
    Choreography: "Coreografia", Camera: "Câmera", "Camera Operator": "Operação de câmera",
    "Additional Directing": "Direção adicional", "Original Writer": "Autor original",
    Story: "Argumento", Songs: "Canções", Cinematographers: "Fotografia", Animation: "Animação",
    "Title Design": "Design de títulos",
  }],
  // A film page's genre links, and every film grid's genre menu (/films/genre/<g>/,
  // /<user>/films/genre/<g>/, /films/popular/this/week/genre/<g>/, /<user>/diary/films/genre/<g>/).
  [GENRE_LINK, {
    Action: "Ação", Adventure: "Aventura", Animation: "Animação", Comedy: "Comédia", Crime: "Crime",
    Documentary: "Documentário", Drama: "Drama", Family: "Família", Fantasy: "Fantasia",
    History: "História", Horror: "Terror", Music: "Música", Mystery: "Mistério", Romance: "Romance",
    "Science Fiction": "Ficção científica", Thriller: "Suspense", "TV Movie": "Filme para TV",
    War: "Guerra", Western: "Faroeste",
  }],
  [".release-table-title, .release-table .type, .js-release-tab-label, .smenu-menu, .smenu", {
    Premiere: "Estreia", Date: "Data", Added: "Adicionado em",
  }],
  // A film grid's sort and filter menus (Letterboxd moves each ul.smenu-menu to the end of body).
  [".smenu-menu, .smenu", {
    "Release Date": "Data de lançamento", "Film Name": "Nome do filme", Shuffle: "Aleatório",
    "When Added": "Quando adicionado", "When Rated": "Quando avaliado", "When Liked": "Quando curtido",
    "Newest First": "Mais recentes primeiro", "Earliest First": "Mais antigos primeiro",
    "Average Rating": "Nota média", "Your Rating": "Tua nota", "Highest First": "Maiores primeiro",
    "Lowest First": "Menores primeiro", "Your Interests": "Teus interesses",
    "Based on films you liked": "Com base nos filmes que tu curtiu",
    "Related to films you liked": "Parecidos com os filmes que tu curtiu", "Film Length": "Duração",
    "Shortest First": "Mais curtos primeiro", "Longest First": "Mais longos primeiro",
    "Remove filters": "Limpar filtros", "Fade watched films": "Esmaecer filmes vistos",
    "Show custom posters": "Mostrar pôsteres personalizados", "Account Filters": "Filtros da conta",
    "Content Filters": "Filtros de conteúdo", "Hide documentaries": "Ocultar documentários",
    "Hide unreleased titles": "Ocultar títulos não lançados",
    ...Object.fromEntries(Object.entries({
      "watched films": "filmes vistos", "liked films": "filmes curtidos", "rated films": "filmes avaliados",
      "logged films": "filmes registrados", "rewatched films": "filmes revistos",
      "reviewed films": "filmes criticados", "films in watchlist": "filmes na watchlist",
      "films you own": "filmes que tu tem", "films with your custom posters": "filmes com teus pôsteres personalizados",
      "films with your custom backdrops": "filmes com teus fundos personalizados",
      "films with private notes": "filmes com notas privadas", "short films": "curtas-metragens",
      "TV shows": "séries de TV", "obscure films": "filmes obscuros", "very obscure films": "filmes muito obscuros",
      "hardcore films": "filmes hardcore", "softcore films": "filmes softcore",
      "films with backdrop": "filmes com fundo", "Nanocrowd films": "filmes do Nanocrowd",
    }).flatMap(([en, pt]) => [[`Show ${en}`, `Mostrar ${pt}`], [`Hide ${en}`, `Ocultar ${pt}`]])),
    Services: "Serviços", "Any Favorite Service": "Qualquer serviço favorito", "Any genre": "Qualquer gênero",
    "Any decade": "Qualquer década", "Any rating": "Qualquer nota", "No rating": "Sem nota",
    "Rating (or range)": "Nota (ou intervalo)", "Drag to define range": "Arraste para definir o intervalo",
    "Upgrade to a": "Assine uma conta", "Powered by JustWatch": "Fornecido por JustWatch",
    // Letterboxd's sentence has two long dashes (char 8212), built here.
    [["account to add your favorite services to this list", "including any service and country pair listed on JustWatch",
      "and to enable one-click filtering by all your favorites."].join(String.fromCharCode(8212))]:
      "para pôr teus serviços favoritos nesta lista (qualquer par de serviço e país do JustWatch) e filtrar por todos eles com um clique.",
    // Sorts of the other grids (reviews, likes, lists, tags, members, a list's own order)
    "When Reviewed": "Quando criticado", "When Updated": "Quando atualizada", "When Published": "Quando publicada",
    "When Created": "Quando criada", "When Followed": "Quando seguiu", "When Joined": "Quando entrou",
    Dates: "Datas", "Oldest First": "Mais antigas primeiro", "Your Diary Date": "Data no teu diário",
    Owner: "Dono", "Review Activity": "Atividade das críticas", "Diary Count": "Quantidade no diário",
    "Review Count": "Quantidade de críticas", "Review Rating": "Nota da crítica",
    "Film Popularity with Friends": "Popularidade entre amigos", "Popularity with Friends": "Popularidade entre amigos",
    Popularity: "Popularidade", "Member Popularity": "Popularidade do membro", "Member Name": "Nome do membro",
    "List Name": "Nome da lista", "List Popularity": "Popularidade da lista", "Reverse Order": "Ordem inversa",
    Frequency: "Frequência", "Tag Name": "Nome da tag", "Last Story": "Última matéria",
    "Organization Type": "Tipo de organização", Name: "Nome",
    // Filters of /films/, /lists/ and /members/hq/
    "Any year": "Qualquer ano", Upcoming: "Em breve", "All Time": "De todos os tempos", "This Year": "Este ano",
    "This Month": "Este mês", "This Week": "Esta semana", "Most Anticipated": "Mais aguardados",
    "Opening Soon (US)": "Estreias em breve (EUA)", "Film Name (A–Z)": "Nome do filme (A a Z)",
    Collections: "Coleções", All: "Tudo", Show: "Mostrar", Public: "Públicas", Private: "Privadas",
    "Shared with Anyone": "Compartilhadas com qualquer um", "Shared with Friends": "Compartilhadas com amigos",
    "Club/Society": "Clube/Sociedade", Educator: "Educação", Exhibitor: "Exibidor",
    "Film/Filmmaker": "Filme/Cineasta", "Genre/Specialty": "Gênero/Especialidade",
    "Industry/Association": "Indústria/Associação", "Media/Publisher": "Mídia/Editora",
    "Platform/Product": "Plataforma/Produto", Streamer: "Streaming", "Studio/Distributor": "Estúdio/Distribuidora",
  }],
  [".grid-toggle, .smenu-menu, .smenu, [class*=toggle]", { Small: "Pequeno", Large: "Grande" }],
  // Split sentences: every piece is translated in place, in Letterboxd's order.
  ["#favourites a", { "favorite films": "filmes favoritos" }],
  [".replace-if-you", { "You want": "Tu quer", "You haven’t": "Tu não", You: "Tu" }],
  ["h1, .replace-if-you", { "to see": "ver" }],
  // "Activity from <friends>" on a film page (its link is /<user>/friends/film/<slug>/).
  ["a[href*='/friends/'], .alter-for-mobile", { friends: "amigos" }],
  [".error-page, .error, section, p", { contact: "fala" }],
  [".comment-controls", { Newest: "Mais recentes" }],
  ["a[href*='/stats/']", { example: "exemplo" }],
  // A Patron's poster and backdrop picker: "This <item> only", "Reset for <item>", "Save changes".
  [".js-image-type, .js-object-name", { poster: "pôster", backdrop: "fundo" }],
  [".content-media-picker-footer", { This: "Só este", only: "", "Reset for": "Restaurar para", changes: "alterações", for: "para" }],
  [".smenu-label", { Show: "Mostrar" }],
  ["button.option, .smenu-menu, .smenu", { Any: "Qualquer" }],
  [".tabbed nav, .tabbed, .sub-nav, .navlist, nav", { Friends: "Amigos", You: "Tu", Incoming: "Recebidas", Blocked: "Bloqueados", All: "Todos" }],
  ["a.accessory", { Official: "Oficiais", All: "Tudo" }],
  [".conjunction", { and: "e" }],
  // "Joined <time>há 2 anos</time>" under an HQ's name
  [".member-since", { Joined: "Entrou" }],
  ["a.view-list", { List: "Lista" }],
  // "Show <supported> HTML" under a comment box: "Ver <o> HTML aceito".
  [".js-allowed-html", { Show: "Ver", supported: "o", HTML: "HTML aceito" }],
  ["a.load-more-button, .load-more", { "View more": "Ver mais" }],
  [onJournal, {
    Awards: "Prêmios", Community: "Comunidade", Interview: "Entrevista", Platform: "Plataforma",
    Spotlight: "Destaque", Subscribe: "Assinar",
  }],
  [(p) => location.pathname.startsWith("/pro") || location.pathname.startsWith("/gift"), {
    "Gift a Subscription": "Presentear com uma assinatura", Recipient: "Destinatário",
    "Optional message": "Mensagem opcional", "One-time gift": "Presente único",
    "Recurring subscription": "Assinatura recorrente", "Give as a gift": "Presentear", Coupon: "Cupom",
    Apply: "Aplicar", Free: "Grátis", Annual: "Anual",
  }],
  [".crewrole", {
    "Original Writers": "Autores originais", "Add. Directing": "Direção adicional",
    "Camera Operators": "Operação de câmera", "Add. Photography": "Fotografia adicional",
    "Additional Photography": "Fotografia adicional",
  }],
  ["th, thead", {
    Count: "Quantidade", Month: "Mês", Day: "Dia", Film: "Filme", Released: "Lançamento",
    Rewatch: "Revisto", Review: "Crítica", Name: "Nome", "half-★": "meia ★",
  }],
  [".month, [class*=datepicker]", MONTHS],
  ["[class*=datepicker]", { Mo: "S", Tu: "T", We: "Q", Th: "Q", Fr: "S", Sa: "S", Su: "D" }],
  [".updated", { Updated: "Atualizada" }],
  [".form-note", { Press: "Pressione", "to complete,": "para completar,", "to create": "para criar" }],
  [".diary-entry-form-wizard-backtrigger", { Back: "Voltar" }],
  ["form", { Post: "Publicar" }],
  [".reveal", { more: "mais" }],
  [".sourcecategory", { Watch: "Assistir", News: "Notícias", Read: "Ler", Listen: "Ouvir", Interview: "Entrevista" }],
  ["footer", { fans: "fãs", from: "do" }],
  // /import/ (Import your data in the settings). Its sentences are split around links (Films,
  // Diary and Ratings come from the main dictionary), so the short pieces stay on this page.
  [onImport, {
    "Import your watched titles": "Importe os títulos que tu viu",
    "Letterboxd’s importer is usually available just to Pro members, but for a limited time we’ve opened it to all!":
      "O importador do Letterboxd costuma ser só para membros Pro, mas por tempo limitado está aberto para todos!",
    "Use this importer to add data to your account (including your": "Use o importador para adicionar dados à tua conta (incluindo teus",
    and: "e",
    "You’ll be able to preview the results before confirming the import.": "Tu vai ver uma prévia do resultado antes de confirmar a importação.",
    "The importer supports CSV files with UTF-8 encoding, containing up to 1,900 titles.":
      "O importador aceita arquivos CSV em UTF-8, com até 1.900 títulos.",
    "Please split larger files into multiple parts and include column names in each file.":
      "Divida arquivos maiores em várias partes e coloque os nomes das colunas em cada uma.",
    "Learn more about the importer.": "Saiba mais sobre o importador.",
    "IMPORTANT: this importer is for": "IMPORTANTE: este importador é para",
    "watched titles": "títulos que tu viu",
    ". You may alternatively": ". Se preferir, tu pode",
    "import to your watchlist": "importar para a tua watchlist", or: "ou", "import to a list": "importar para uma lista",
    "Select a File": "Escolher arquivo", "Start Import": "Começar importação",
    // The summary after a file is chosen (/import/csv/)
    "Import summary": "Resumo da importação", "Matching complete.": "Conferência concluída.",
    "Check the results and complete your import below.": "Confira os resultados e conclua a importação abaixo.",
    "Hide successful matches": "Ocultar os que deram certo",
    "All titles matched successfully": "Todos os títulos foram encontrados",
    "Skipping duplicate entry for…": "Pulando registro repetido de…",
    "This entry already exists in your diary. Any new rating, review or tags will be added.":
      "Este registro já está no teu diário. Nota, crítica ou tags novas serão adicionadas.",
    "Replace title": "Trocar título", "Remove title": "Remover título",
    "Replace this title": "Trocar este título", "Remove this title": "Remover este título",
    "Restore this title": "Restaurar este título",
    "No match found.": "Nenhum resultado.", "Would you like to": "Quer", "search for the title": "buscar o título",
    "Enter name of title...": "Digite o nome do título...",
    "Create diary entries based on watched dates": "Criar registros no diário pelas datas em que tu viu",
    "Import reviews": "Importar críticas", "Import ratings": "Importar notas", "Import tags": "Importar tags",
    "Import Titles": "Importar títulos", "View your profile": "Ver teu perfil",
    // The progress line: "<strong>3</strong> titles matched from <strong>9</strong> in your file.",
    // then "<n> titles processed from <m> in your file." while saving.
    // "matched from" is just "de": the count before it is one node, so "1 título encontrados" would show.
    title: "título", titles: "títulos", "matched from": "de", "in your file.": "no teu arquivo.",
    "titles processed from": "títulos processados de",
    "Preparing account import": "Preparando a importação da conta",
    "Preparing watchlist import": "Preparando a importação da watchlist",
    "Preparing list import": "Preparando a importação da lista",
    // The watchlist and list importers (/import/watchlist/, /import/list/)
    "Add Titles To Watchlist": "Adicionar títulos à watchlist", "Return to watchlist": "Voltar para a watchlist",
    "Import notes": "Importar anotações", "Replace existing list with imported titles": "Trocar a lista atual pelos títulos importados",
    "Add titles to list": "Adicionar títulos à lista", "Adding titles…": "Adicionando títulos…",
  }],
  [onSettings, {
    // Header and tabs
    "Account Settings": "Configurações da conta", "Upgrade to": "Assine o",
    "for additional features": "para ter mais recursos", Subscribe: "Assinar",
    Auth: "Acesso", Connections: "Conexões", Notifications: "Notificações",
    "Stores & Streaming": "Lojas e streaming", Data: "Dados", "Account Data": "Dados da conta",
    "Deactivate account": "Desativar conta",
    // Profile
    "Edit username": "Editar nome de usuário", Username: "Nome de usuário", "Given name": "Nome",
    "Family name": "Sobrenome", "Email address": "E-mail", Location: "Localização", Website: "Site",
    Pronoun: "Pronome", "(Help)": "(Ajuda)", Posters: "Pôsteres", Replies: "Respostas",
    "Include profile in the": "Incluir perfil na seção", section: " ", "Adult content": "Conteúdo adulto",
    "Favorite Films": "Filmes favoritos", "Drag posters to reorder.": "Arraste os pôsteres para reordenar.",
    // Auth
    Password: "Senha", "Change password": "Alterar senha", "Current password": "Senha atual",
    "New password": "Nova senha", "Confirm new password": "Confirme a nova senha", Change: "Alterar",
    "Two-Factor Authentication": "Autenticação em dois fatores",
    "Enable two-factor authentication": "Ativar autenticação em dois fatores", Enable: "Ativar",
    "Two-factor authentication (2FA,": "A autenticação em dois fatores (2FA,", "learn more": "saiba mais",
    ") adds an additional level of security to your account by requiring more than just a password to sign in.":
      ") protege mais tua conta, pedindo mais que só a senha para entrar.",
    "Two-factor auth code": "Código de dois fatores",
    // Avatar
    "Drag and drop image": "Arraste e solte a imagem", "Select New Avatar": "Escolher novo avatar",
    "Load from": "Carregar do", Remove: "Remover", Rotate: "Girar", "Save Avatar": "Salvar avatar",
    "Avatars must be": "Avatares devem estar em", or: "ou",
    "format with maximum dimensions of 4,096px. If you connect your": "com no máximo 4.096px. Se tu conectar tua",
    "X account": "conta do X", "or have a": "ou tiver um",
    "these may be used, but uploading your own takes precedence.": "eles podem ser usados, mas a imagem que tu enviar tem prioridade.",
    // Connections
    "X (formerly Twitter)": "X (antigo Twitter)",
    "Connect your X (formerly Twitter) account to display a link on your profile page and grab your avatar picture.":
      "Conecte tua conta do X (antigo Twitter) para mostrar um link no teu perfil e usar a foto dela como avatar.",
    "You can share Letterboxd links on X without connecting your account.":
      "Tu pode compartilhar links do Letterboxd no X sem conectar tua conta.",
    "Learn about": "Saiba mais sobre",
    "auto-publishing your content to other platforms.": "a publicação automática do teu conteúdo em outras plataformas.",
    Connect: "Conectar",
    // Notifications
    "Email notifications": "Notificações por e-mail", General: "Geral",
    "New followers": "Novos seguidores", "New comments in subscribed threads": "Novos comentários nas conversas que sigo",
    "Only send activity notifications for members you follow": "Só avisar sobre atividade de membros que sigo",
    "Personalized suggestions for": "Sugestões personalizadas da", "Reminders when": "Lembretes quando os",
    "Letterboxd Video Store rentals": "aluguéis da Letterboxd Video Store", "are about to expire": "estiverem para expirar",
    "A weekly": "O resumo semanal", "summary of community activity": "da atividade da comunidade",
    "Occasional Letterboxd news": "Notícias ocasionais do Letterboxd",
    "Our fortnightly": "A newsletter quinzenal",
    "newsletters, covering theatrical and streaming-release highlights and other movie news":
      "traz os destaques das estreias no cinema e no streaming e outras notícias de cinema",
    "Our monthly": "A newsletter mensal",
    "newsletter, covering restorations, re-releases and repertory screenings":
      "traz restaurações, relançamentos e sessões de repertório",
    "Letterboxd will": "O Letterboxd", never: "nunca",
    "share your email address with a third party. Partner offers are emails from Letterboxd about exclusive content, screening invitations, giveaways, discounts or similar.":
      "compartilha teu e-mail com terceiros. As ofertas de parceiros são e-mails do Letterboxd sobre conteúdo exclusivo, convites para sessões, sorteios, descontos e afins.",
    "Scan or copy the 2FA setup key below into an app like": "Escaneie ou copie a chave de configuração do 2FA abaixo num app como",
    ", or store it in your browser, OS or third-party password manager.": ", ou guarde no navegador, no sistema ou num gerenciador de senhas.",
    "Can’t scan?": "Não consegue escanear?", "Show 2FA setup key": "Mostrar a chave do 2FA",
    "Your setup key for 2FA": "Tua chave de configuração do 2FA",
    "Add this key to your authenticator app or password manager.": "Adicione esta chave ao teu app autenticador ou gerenciador de senhas.",
    "I’m at least 18 years old and consent to seeing visual content of an adult nature in friends’ activity and search results":
      "Tenho pelo menos 18 anos e aceito ver conteúdo visual adulto na atividade dos amigos e nos resultados de busca",
    "Example use:": "Exemplo:",
    "Pick a favorite film": "Escolha um filme favorito", "Name of Film": "Nome do filme",
    "Our awards-season newsletters (including": "As newsletters da temporada de prêmios (incluindo",
    "), covering red-carpet news and views": "), com notícias e opiniões do tapete vermelho",
    "Occasional offers from trusted": "Ofertas ocasionais de", partners: "parceiros de confiança",
    "(sent by Letterboxd)": "(enviadas pelo Letterboxd)",
    "Push notifications—":"Notificações push: ", "New likes for your reviews": "Novas curtidas nas tuas críticas",
    "New likes for your lists": "Novas curtidas nas tuas listas",
    "Platform and account alerts": "Alertas da plataforma e da conta", "Suggestions for": "Sugestões de",
    "Letterboxd content": "conteúdo do Letterboxd",
    "You have no devices registered for push notifications.": "Nenhum aparelho registrado para notificações push.",
    // Stores and data
    "Including iTunes": "Inclui o iTunes", "UK physical media": "Mídia física do Reino Unido",
    "Upgrade to a": "Assine uma", "Pro account": "conta Pro",
    "to select and filter by additional services you subscribe to.": "para escolher e filtrar outros serviços que tu assina.",
    "Select from any service/country pairing on": "Escolha qualquer par de serviço e país do",
    "as well as all Apple TV countries.": "e todos os países da Apple TV.", "Become a Pro!": "Seja Pro!",
    "Account data": "Dados da conta",
    "Import data to your account, or export your account in CSV format:": "Importe dados para tua conta ou exporte tua conta em CSV:",
    "Import your data": "Importar teus dados", "Export your data": "Exportar teus dados",
    "Choose which marketing emails we send you in": "Escolha quais e-mails de marketing a gente te manda em",
    // The Export your data window, split around <abbr>CSV</abbr>
    "We value your right to retrieve any data you’ve given us. Click below to generate a zip file containing":
      "Tu tem o direito de pegar de volta qualquer dado que nos deu. Clique abaixo para gerar um zip com arquivos",
    "s of your profile, films, reviews, lists and more. This data export includes your deleted content and reviews of deleted titles.":
      " do teu perfil, filmes, críticas, listas e mais. A exportação inclui o conteúdo que tu apagou e as críticas de títulos que saíram do site.",
    "Comma-Separated Values format": "Formato de valores separados por vírgula",
    "Export Data": "Exportar dados",
    // The Deactivate account window
    "By deactivating your account, you will no longer be able to sign in, your activity will be removed from Letterboxd and your username might be claimed by another member. Following deactivation, we will email you options to expedite deletion, or to recover your account.":
      "Ao desativar tua conta, tu não vai mais conseguir entrar, tua atividade sai do Letterboxd e outro membro pode ficar com teu nome de usuário. Depois da desativação, a gente te manda um e-mail com opções para apressar a exclusão ou recuperar a conta.",
    "Account password": "Senha da conta",
    "You can request all content associated with your account be permanently deleted from our servers. Deletion requests take between 30 and 90 days to complete, during which time the account may be recovered. Once permanently deleted, accounts cannot be recovered.":
      "Tu pode pedir que todo o conteúdo da tua conta seja apagado de vez dos nossos servidores. O pedido leva de 30 a 90 dias para ser concluído, e nesse tempo a conta ainda pode ser recuperada. Depois de apagada de vez, a conta não volta mais.",
    "Permanently delete this account": "Apagar esta conta de vez",
    "Deactivate Account": "Desativar conta",
    // "[Any] custom posters will be shown", "[Anyone] can reply to your content": a select and
    // the rest of its sentence.
    "custom posters will be shown": "pôster personalizado será mostrado",
    "can reply to your content": "pode responder ao teu conteúdo",
    "Read our post on pronouns": "Leia nosso post sobre pronomes",
    "Read our post on custom posters": "Leia nosso post sobre pôsteres personalizados",
    "Read our post on adult titles": "Leia nosso post sobre títulos adultos",
    "This default can be overridden on<br /> individual reviews and lists": "Dá para mudar esse padrão<br /> em cada crítica e lista",
    "Add favorite": "Adicionar favorito", "Copy one-time password to clipboard": "Copiar a senha de uso único",
  }],
  ["#frm-poster-mode", { Any: "Qualquer", No: "Nenhum" }],
  ["#frm-comment-policy", { Anyone: "Qualquer um", "Friends (people you follow)": "Amigos (quem tu segue)", You: "Só tu" }],
  // Signed out. The header's sign-in row ("Remember< me>", "Forgotten< username or password>?"),
  // the /sign-in/ page and the join modal.
  ["#signin, .signin-form, .register-form, [class*=standalone-flow]", {
    Username: "Usuário", Password: "Senha", "Email address": "E-mail", Remember: "Lembrar", me: "de mim",
    Forgotten: "Esqueceu", "username or password": "o usuário ou a senha",
  }],
  [".consent-note, [class*=standalone-flow]", { Our: "O nosso" }],
  // "Below are some popular reviews and lists from this week. <Sign up> to create your own."
  [".popular-content", { "Sign up": "Cadastre-se", "to create your own.": "para criar as tuas." }],
  // "Also available on <iOS, Apple TV>< and ><Android>" (the "and" is for screen readers)
  [".platforms", { and: "e" }],
  // The counts under the hero's posters (icons with hidden labels)
  [".poster-meta", { "Views:": "Visualizações:", "Likes:": "Curtidas:" }],
  // A submit button's own text is its value attribute.
  ["input[type=submit], input[type=button]", {
    Search: "Buscar", "Sign up": "Criar conta", Submit: "Enviar", "Save Changes": "Salvar alterações",
  }],
  // The eye button of a film he watched reads "Remove" while hovered.
  ["[data-component-class=WatchLink]", { Remove: "Remover" }],
  [".searchgroup", { Submit: "Enviar" }],
  [".mini-colophon", { pitches: "propostas de pauta" }],
];
// Only text whose trimmed form is a key of some scope pays for the closest() calls.
const SCOPED_KEYS = new Set(PT_SCOPED.flatMap(([, dict]) => Object.keys(dict)));

// "1,285,655" is written "1.285.655" in Portuguese and "4.04" is "4,04" (a "2.5K" stays as is).
const num = (n) => (/^\d{1,3}(,\d{3})+$/.test(n) ? n.replace(/,/g, ".") : /^\d+\.\d+$/.test(n) ? n.replace(".", ",") : n);
const count = (one, many) => (m, n) => `${num(n)} ${n === "1" ? one : many}`;
const DAYS = { Monday: "na segunda-feira", Tuesday: "na terça-feira", Wednesday: "na quarta-feira",
  Thursday: "na quinta-feira", Friday: "na sexta-feira", Saturday: "no sábado", Sunday: "no domingo" };
const MONTH_NAMES = ["janeiro", "fevereiro", "março", "abril", "maio", "junho", "julho", "agosto",
  "setembro", "outubro", "novembro", "dezembro"];
const MONTH_RE = "(Jan|Feb|Mar|Apr|May|Jun|Jul|Aug|Sep|Oct|Nov|Dec)";
const FULL_MONTH_RE = "(January|February|March|April|May|June|July|August|September|October|November|December)";
const fullMonth = (mo) => MONTH_NAMES[Object.keys(MONTHS).indexOf(mo.slice(0, 3))];
// "Dec 3, 2026, 11:52 PM" (a time's tooltip) -> "3 dez 2026, 23:52"
const clock = (h, min, ampm) => `${(Number(h) % 12) + (ampm === "PM" ? 12 : 0)}:${min}`;
// A time.timeago's short form: 44m, 3h, 6d, 2w, 1mo, 7y.
const AGO = { s: ["s", "s"], m: ["min", "min"], h: ["h", "h"], d: ["d", "d"], w: ["sem", "sem"],
  mo: ["mês", "meses"], y: ["ano", "anos"] };
const ROLES = {
  director: "Direção", directors: "Direção", producer: "Produção", writer: "Roteiro", editor: "Montagem",
  cinematography: "Fotografia", composer: "Trilha sonora", choreography: "Coreografia",
  "costume design": "Figurino", casting: "Seleção de elenco", makeup: "Maquiagem", sound: "Som",
  "visual effects": "Efeitos visuais", "special effects": "Efeitos especiais",
  "production design": "Direção de arte", "art direction": "Direção de arte", stunts: "Dublês",
  lighting: "Iluminação", "camera operator": "Operação de câmera", "executive producer": "Produção executiva",
  "original writer": "Autor original", "set decoration": "Cenografia", songs: "Canções",
  "title design": "Design de títulos", hairstyling: "Cabelo", "assistant director": "Assistente de direção",
  "additional directing": "Direção adicional", "additional photography": "Fotografia adicional",
  story: "Argumento", animation: "Animação", camera: "Câmera",
};
// Patterns only tried inside one part of the page (a scope, as in PT_SCOPED).
const PT_SCOPED_PATTERNS = [
  ["time, .timeago", [
    [/^on (\d{4}-\d\d-\d\d)$/, "em $1"],
    [/^(\d+)(s|m|h|d|w|mo|y)$/, (m, n, u) => `${n} ${AGO[u][n === "1" ? 0 : 1]}`],
  ]],
  // A person in search results: "Editor for <film>" -> "Montagem em <film>".
  [".film-metadata", [
    [/^([A-Za-z. ]+) for$/, (m, role) => (ROLES[role.toLowerCase()] ? `${ROLES[role.toLowerCase()]} em` : m)],
  ]],
  [".smenu-menu, .smenu", [
    [/^(.+)’s Diary Date$/, "Data no diário de $1"],
    [/^(.+)’s Rating$/, "Nota de $1"],
  ]],
  // The import summary: a title's watched date, and the count once the import is saved.
  [".view-date", [
    [new RegExp(`^(Re)?[Ww]atched ${MONTH_RE} (\\d{1,2}), (\\d{4})$`),
      (m, re, mo, d, y) => `${re ? "Revisto" : "Visto"} em ${d} ${MONTHS[mo]} ${y}`],
  ]],
  [".js-import-progress", [
    [/^Saved ([\d,]+) titles?\.$/, (m, n) => `${num(n)} ${n === "1" ? "título salvo" : "títulos salvos"}.`],
  ]],
  [".replace-if-you, h1, .ui-block-heading, p, section", [
    [/^logged any entries for films during (\d{4})\.$/, "registrou nenhum filme em $1."],
  ]],
];
const PT_PATTERNS = [
  [/^Show (\d+) more$/, "Mostrar mais $1"],
  [/^([\d.,]+[KM]?)\s+likes?$/, count("curtida", "curtidas")],
  [/^(\d+)\s+mins?$/, "$1 min"],
  [/^(\d+)\s+mins?(\s+)More at$/, "$1 min$2Mais em"],
  [/^([\d.,]+[KM]?)\s+fans$/, "$1 fãs"],
  [/^There are ([\d,.]+) films\.$/, (m, n) => `Há ${num(n)} filmes.`],
  [/^There are ([\d,.]+) films similar to$/, (m, n) => `Há ${num(n)} filmes parecidos com`],
  [/^There is 1 film similar to$/, "Há 1 filme parecido com"],
  [/^([\d.,]+[KM]?)\s+titles?$/, count("título", "títulos")],
  [/^([\d.,]+[KM]?)\s+[Cc]omments?$/, count("comentário", "comentários")],
  [/^([\d.,]+[KM]?)\s+followers?$/, count("seguidor", "seguidores")],
  [/^following ([\d.,]+[KM]?)$/, (m, n) => `seguindo ${num(n)}`],
  [/^([\d.,]+[KM]?)\s+[Ww]atched$/, (m, n) => `${num(n)} ${n === "1" ? "viu" : "viram"}`],
  [/^([\d.,]+[KM]?)\s+clones?$/, count("clone", "clones")],
  [/^([\d,]+) entr(y|ies) in list$/, (m, n, y) => `${num(n)} ${y === "y" ? "item" : "itens"} na lista`],
  // "Newest 19" and a long dash (char 8212) over a list's comments
  [new RegExp(`^Newest ([\\d,]+) ${String.fromCharCode(8212)}$`), (m, n) => `Os ${num(n)} mais recentes ·`],
  [/^Season (\d+), Episode (\d+)$/, "Temporada $1, episódio $2"],
  [new RegExp(`^${FULL_MONTH_RE} #(\\d+)$`), (m, mo, n) => `${fullMonth(mo)[0].toUpperCase()}${fullMonth(mo).slice(1)} #${n}`],
  [/^on (Monday|Tuesday|Wednesday|Thursday|Friday|Saturday|Sunday)$/, (m, d) => DAYS[d] + ","],
  [new RegExp(`^${MONTH_RE} (\\d{1,2}), (\\d{4})$`), (m, mo, d, y) => `${d} ${MONTHS[mo]} ${y}`],
  [new RegExp(`^${MONTH_RE} (\\d{1,2}), (\\d{4}),? (\\d{1,2}):(\\d\\d) (AM|PM)$`),
    (m, mo, d, y, h, min, ap) => `${d} ${MONTHS[mo]} ${y}, ${clock(h, min, ap)}`],
  [new RegExp(`^Joined ${MONTH_RE} (\\d{1,2}), (\\d{4})$`), (m, mo, d, y) => `Entrou em ${d} ${MONTHS[mo]} ${y}`],
  [/^(\d+) of (\d+)$/, "$1 de $2"],
  [/^([\d.]+) Stars?$/, (m, n) => `${num(n)} ${n === "1" ? "estrela" : "estrelas"}`],
  // Tooltips
  [/^Watched by ([\d,]+) members?$/, (m, n) => `Visto por ${num(n)} ${n === "1" ? "membro" : "membros"}`],
  [/^Liked by ([\d,]+) members?$/, (m, n) => `Curtido por ${num(n)} ${n === "1" ? "membro" : "membros"}`],
  [/^Appears in ([\d,]+) lists?$/, (m, n) => `Aparece em ${num(n)} ${n === "1" ? "lista" : "listas"}`],
  [/^([\d,]+) (half-★|[★]+½?) ratings? \((\d+%)\)$/,
    (m, n, s, p) => `${num(n)} ${n === "1" ? "nota" : "notas"} ${s === "half-★" ? "de meia ★" : s} (${p})`],
  [/^Select your preferred (poster|backdrop)$/, (m, k) => `Escolha teu ${k === "poster" ? "pôster" : "fundo"}`],
  [/^([\d,]+) films? liked$/, (m, n) => `${num(n)} ${n === "1" ? "filme curtido" : "filmes curtidos"}`],
  [/^([\d,]+) films? watched$/, (m, n) => `${num(n)} ${n === "1" ? "filme visto" : "filmes vistos"}`],
  [/^No (half-★|[★]+½?) ratings$/, (m, s) => `Nenhuma nota ${s === "half-★" ? "de meia ★" : s}`],
  [/^Weighted average of ([\d.]+) based on ([\d,]+) ratings?$/,
    (m, a, n) => `Média ponderada de ${num(a)} com base em ${num(n)} ${n === "1" ? "nota" : "notas"}`],
  [/^Statistics for (.+)$/, "Estatísticas de $1"],
  [/^Read (.+)’s review$/, "Ler a crítica de $1"],
  [/^Search (.+)’s reviews and lists$/, "Buscar nas críticas e listas de $1"],
  [/^(.+) \(voice\)$/, "$1 (voz)"],
  [/^([\d,.]+)\s+films watched$/, "$1 filmes vistos"],
  [/^([\d.,]+[KM]?)\s+films?$/, count("filme", "filmes")],
  [/^([\d.,]+[KM]?)\s+reviews?$/, count("crítica", "críticas")],
  [/^([\d.,]+[KM]?)\s+lists?$/, count("lista", "listas")],
  [/^(\d+(?:\.\d+)?) out of 5$/, (m, n) => `${num(n)} de 5`],
  [/^of ([\d,.]+)$/, "de $1"],
  [/^(\d{1,2}) (Jan|Feb|Mar|Apr|May|Jun|Jul|Aug|Sep|Oct|Nov|Dec) (\d{4})$/, (m, d, mo, y) => `${d} ${MONTHS[mo]} ${y}`],
  [/^(January|February|March|April|May|June|July|August|September|October|November|December), (\d{4})$/,
    (m, mo, y) => `${["janeiro", "fevereiro", "março", "abril", "maio", "junho", "julho", "agosto",
      "setembro", "outubro", "novembro", "dezembro"][Object.keys(MONTHS).indexOf(mo.slice(0, 3))]} de ${y}`],
  [/^(a|an|\d+) (minute|hour|day|week|month|year)s? ago$/, (m, n, unit) => {
    const one = n === "a" || n === "an";
    const pt = { minute: ["minuto", "minutos"], hour: ["hora", "horas"], day: ["dia", "dias"],
      week: ["semana", "semanas"], month: ["mês", "meses"], year: ["ano", "anos"] }[unit];
    return `há ${one ? "1" : n} ${pt[one || n === "1" ? 0 : 1]}`;
  }],
  [/^№ (\d+) in the Letterboxd Top (\d+)$/, "№ $1 no Top $2 do Letterboxd"],
  [/^Star of (\d+) films?, including$/, (m, n) => `Atuou em ${n} ${n === "1" ? "filme" : "filmes"}, entre eles`],
];
// A label in front of text a person or the catalogue wrote (alternative titles, a search query,
// a story's source, a member's name): only the anchored label is replaced, the rest stays as is.
// The importer's options line ("Titles will be marked as watched and diary entries, reviews,
// ratings and tags will be added as part of this import. There is no undo...") is put together
// by Letterboxd's script from the ticked boxes, so it is translated piece by piece.
const IMPORT_ITEMS = { "diary entries": "entradas no diário", reviews: "críticas", "list notes": "anotações da lista",
  ratings: "notas", tags: "tags" };
function importOptionsPt(s) {
  const fixed = {
    "No changes will be made to your watched titles.": "Nada vai mudar nos títulos que tu viu.",
    // The server's line before the script rewrites it
    "Titles will be marked as watched and have dates, reviews, ratings and tags added (as applicable) as part of this import.":
      "Os títulos serão marcados como vistos e receberão datas, críticas, notas e tags (quando houver) nesta importação.",
    "You cannot import tags by themselves. You must import them with reviews or watched dates.":
      "Não dá para importar só as tags. Elas precisam vir com críticas ou datas em que tu viu.",
  };
  if (fixed[s]) return fixed[s];
  const up = (t) => t[0].toUpperCase() + t.slice(1);
  return s
    .replace(" Tags cannot be added without a review or a viewing date.",
      " As tags só entram junto com uma crítica ou uma data em que tu viu.")
    .replace("There is no undo, so please be careful!", "Não dá para desfazer, então cuidado!")
    .replace("There is nothing to import. Please select a", "Não há nada para importar. Escolha um arquivo")
    .replace(/>valid<\/a> import file\./, ">válido</a>.")
    .replace("The existing list will be replaced", "A lista atual será substituída")
    .replace(/(T|t)itles will be marked as watched/, (m, t) => `${t === "T" ? "Os" : "os"} títulos serão marcados como vistos`)
    .replace(/\b(diary entries|reviews|list notes|ratings|tags)\b/gi,
      (m) => (m[0] === m[0].toUpperCase() ? up(IMPORT_ITEMS[m.toLowerCase()]) : IMPORT_ITEMS[m.toLowerCase()]))
    .replace(/ and\b/g, " e")
    .replace("will be added as part of this import.", "serão adicionadas nesta importação.")
    .replace("as part of this import.", "nesta importação.");
}

const PT_PREFIXES = [
  [/^Showing matches for /, "Resultados para "],
  [/^(No changes|You cannot import|There is nothing|The existing list|Titles will be|Diary entries|Reviews|List notes|Ratings|Tags)[\s\S]*$/,
    importOptionsPt, "#import-options-text"],
  [/^Alternative titles: /, "Títulos alternativos: "],
  [/^Original title: /, "Título original: "],
  [/^Also known as: /, "Também conhecido como: "],
  [/^Story by /, "Matéria de "],
  [/^Follow (?=\S)/, "Seguir ", ".button-text"],
  [/^Following (?=\S)/, "Seguindo ", ".button-text"],
  [/^Alternative title: /, "Título alternativo: "],
  // Tooltips and screen-reader labels around a name, a service or a film
  [/^Rated by /, "Avaliado por "],
  [/^Reviewed by /, "Criticado por "],
  [/^Watched by (?=\D)/, "Visto por "],
  [/^Liked by (?=\D)/, "Curtido por "],
  [/^View on /, "Ver em "],
  [/^Letterboxd on /, "Letterboxd no "],
  [/^Rent from /, "Alugar em "],
  [/^Buy from /, "Comprar em "],
  [/^Watch at /, "Assistir em "],
  [/^Flag for (the )?/, "Bandeira: "],
  [/^Poster for /, "Pôster de "],
  [/^RSS feed for /, "Feed RSS de "],
  // A list editor's row buttons ("Delete <film>", "Actions for <film>")
  [/^Actions for /, "Ações: ", "button"],
  [/^Delete (?=\S)/, "Apagar ", "button.action"],
];
// What people wrote: reviews, bios, list notes, comments. Letterboxd marks most of it
// .body-text.-prose; the rest of .body-text (the profile's favorites box, empty states, the
// "There are N films" line, help paragraphs) is its own interface and is translated.
const PEOPLE_TEXT = ".body-text.-prose, .js-review-body, .js-bio-content, .bio, .collapsible-text, " +
  ".js-collapsible-text, .comment-body, .activity-comment-text, .list-description";
const PT_SKIP =
  // A review page is one section.review: only its text is skipped, not its buttons and comments.
  "script, style, textarea, input, select, [contenteditable], div.review:not(.-boxed), " + PEOPLE_TEXT + ", " +
  ".frame-title, .headline-1, .title-1, .film-title-wrapper, " +
  ".displayname, .person-display-name, .list-title, .text-sluglist, .cast-list, .tag, a[href*='/tag/'], " +
  ".lbx-stream, .lbx-none";
// Letterboxd's own labels inside skipped blocks: a genre link (one of the fixed genres) in a list
// of names, the cast list's "Show All…", a story's category in front of its blurb, a review's
// spoiler warning, the "no review yet" box of his own diary entry.
const PT_INSIDE_SKIP = `${GENRE_LINK}, #has-cast-overflow, .sourcecategory, .collapsible-text .reveal, ` +
  ".js-spoiler-container, .js-spoiler-container > *, .show-for-owner > .review.-boxed *, " +
  // Two settings selects whose options are Letterboxd's words (the value sent stays English).
  "#frm-poster-mode > option, #frm-comment-policy > option, " +
  // The signed-out home page's hero (Letterboxd's pitch, set as a big headline).
  ".homepage-welcome > .headline-1, " +
  // The film page's themes tab ends its list of themes with "Show All…".
  ".text-sluglist > a.text-slug[href$='/themes/'], " +
  // The home page's news teaser ends its blurb with a "Read more" link to the story.
  ".content-teaser .body-text a.more";
const translated = new Map(); // text node -> its English original, to undo when switched off

function inScope(parent, scope) {
  return typeof scope === "function" ? scope(parent) : Boolean(parent.closest(scope));
}

// Only the regex patterns that wrap a name or title in fixed words ("Poster for X", "X (voice)",
// "Rated by X", "Watched by N members"); a bare word never matches here.
function translatePatterns(text, parent) {
  const key = text.trim().replace(/\s+/g, " ");
  if (!key) return null;
  for (const [re, to] of PT_PATTERNS) if (re.source.includes(" ") && re.test(key)) return key.replace(re, to);
  for (const [re, to, scope] of PT_PREFIXES) if (re.test(key) && (!scope || inScope(parent, scope))) return key.replace(re, to);
  return null;
}

// patternsOnly: the text may be a name or a title (a cast tooltip, an avatar, a poster's alt),
// so a whole-string dictionary match ("Director", "Home") must not apply; only the anchored
// patterns around it ("Poster for <title>", "<role> (voice)") do.
function translateFrom(text, parent, patternsOnly) {
  if (patternsOnly) return translatePatterns(text, parent);
  const raw = text;
  const trimmed = raw.trim();
  if (!trimmed) return null;
  // Letterboxd glues some labels with no-break spaces ("Mobile&nbsp;site") or breaks them over
  // template lines: any run of white space is looked up as one space.
  const key = trimmed.replace(/\s+/g, " ");
  let out;
  if (parent && SCOPED_KEYS.has(key)) {
    for (const [scope, dict] of PT_SCOPED) {
      if (dict[key] !== undefined && inScope(parent, scope)) {
        out = dict[key];
        break;
      }
    }
  }
  if (out === undefined) out = PT[key] ?? PT[raw];
  if (out === undefined && parent && key.length <= 80) {
    for (const [scope, list] of PT_SCOPED_PATTERNS) {
      for (const [re, to] of list) if (re.test(key) && inScope(parent, scope)) {
        out = key.replace(re, to);
        break;
      }
      if (out !== undefined) break;
    }
  }
  if (out === undefined && key.length <= 80) {
    for (const [re, to] of PT_PATTERNS) if (re.test(key)) {
      out = key.replace(re, to);
      break;
    }
  }
  if (out === undefined && parent) {
    for (const [re, to, scope] of PT_PREFIXES) if (re.test(key) && (!scope || inScope(parent, scope))) {
      out = key.replace(re, to);
      break;
    }
  }
  if (out === undefined) return null;
  return PT[raw] !== undefined && out === PT[raw] ? out : raw.replace(trimmed, out);
}

// A link straight to a film, a list or someone's review shows a title: never translated. Deeper
// links (/film/x/crew/, /film/x/ratings/) are the page's own tabs and headings.
// Tested on the link's path (no ?query or #hash, absolute or relative); a numbered review
// (/user/film/slug/2/) is a title link too.
const TITLE_LINK = /^(\/[^/]+)?\/(film|list)\/[^/]+(\/\d+)?\/?$/;
function inTitleLink(el) {
  const a = el.closest("a[href]");
  // /list/new/ is the "Start a new list…" action, not a list's title; a "#" link (Report this
  // page) only opens a menu, though its pathname is the page's own.
  return Boolean(a && a.hostname === location.hostname && TITLE_LINK.test(a.pathname) &&
    a.pathname !== "/list/new/" && !a.getAttribute("href").startsWith("#"));
}

function setText(node, to) {
  if (to === null || to === node.nodeValue) return;
  translated.set(node, node.nodeValue);
  node.nodeValue = to;
}

// "<Jay>’s films" (a review page's heading): Portuguese puts the word before the name, so the
// "’s films" node goes empty and our own text node "Filmes de " is added before the name's span
// (removed again when the translation is switched off).
const OWNER_HEADINGS = { "’s films": "Filmes de " };
const inserted = [];
function ownerHeading(node, owner) {
  const name = node.previousSibling;
  // Never inside a React component (its next render would meet a node it does not own).
  if (!(name instanceof Element) || !name.matches(".shortname-width-limit") || name.closest(PT_SKIP) ||
    name.closest(".react-component, [data-component-class]")) return;
  setText(node, "");
  const before = name.previousSibling;
  if (before && before.lbxInserted) return;
  const text = document.createTextNode(owner);
  text.lbxInserted = true;
  inserted.push(text);
  name.before(text);
}

// The settings page's pronoun example ("Example use: <name> added <Pride> to <his> watchlist") is
// built the same way, with the pronoun in its own span that the select rewrites.
const SUMMARY = ".activity-summary, .attribution-detail, .notes:has(> #pronoun-name)";
function translateNode(node) {
  const parent = node.parentElement;
  if (!parent) return;
  const owner = OWNER_HEADINGS[node.nodeValue.trim()];
  if (owner) return ownerHeading(node, owner);
  // The lookup first: most text on a page has no translation, and the checks below (closest()
  // against long selector lists) cost several times more than it does on a 7,000-node page.
  const to = translateFrom(node.nodeValue, parent);
  if (to === null) return;
  if (!parent.matches(PT_INSIDE_SKIP) && parent.closest(PT_SKIP)) return;
  // An activity line is one sentence built from several nodes: translateSummary reads it whole.
  if (parent.closest(SUMMARY)) return;
  // A review's heading ("Review by <name>") is a link to the review: only its own label is
  // translated there (the name sits in .displayname, which is skipped).
  // The film panel's "Logged" links to his own entry (/user/film/slug/) but shows no title.
  // A time inside a comment's permalink is never a title either.
  // A reviewer's avatar on the film page links to the review; its "Reviewed by <name>" is a label.
  if (inTitleLink(parent) && !(parent.matches("a.context") && node.nodeValue.trim() === "Review by") &&
    !parent.matches(".watchedstate-avatar > .review") &&
    !parent.closest(".actions-panel, time")) return;
  setText(node, to);
}

// ---------- Activity lines ----------
// "<name> rewatched, liked and rated <film> ★★★ on Saturday Nov 28, 2026", "<name> liked
// <kyle’s> ★★ review of <film>", "<name> added <film> to his watchlist", "You liked <film> 44m".
// Each piece keeps its place (no node moves): the verbs, the joining words and the date are
// translated, the names and titles stay, and a possessive "kyle’s" loses its "’s" when the verb
// in front already says "a crítica de".
const VERBS = {
  watched: "viu", rewatched: "reviu", liked: "curtiu", rated: "avaliou", reviewed: "criticou",
  logged: "registrou", added: "adicionou", followed: "seguiu", created: "criou", cloned: "clonou",
  updated: "atualizou", wrote: "escreveu", "commented on": "comentou", "replied to": "respondeu",
};
function verbsPT(text) {
  const m = text.match(/^(You )?([a-z][a-z ,]*)$/);
  if (!m) return null;
  const pt = m[2].split(/, and |, | and /).map((v) => VERBS[v]);
  if (!pt.length || pt.some((v) => !v)) return null;
  const last = pt.pop();
  return (m[1] ? "Tu " : "") + (pt.length ? `${pt.join(", ")} e ${last}` : last);
}
const POSSESSIVE = /^(.+?)[’']s$/;
const ownWatchlist = (a) => /\/watchlist\/?$/.test(a.getAttribute("href") || "");

function nextElement(node) {
  let n = node.nextSibling;
  while (n && n.nodeType === Node.TEXT_NODE && !n.nodeValue.trim()) n = n.nextSibling;
  return n && n.nodeType === Node.ELEMENT_NODE ? n : null;
}

function translateSummary(p) {
  if (p.closest(PT_SKIP)) return;
  const walker = document.createTreeWalker(p, NodeFilter.SHOW_TEXT);
  const nodes = [];
  for (let n = walker.nextNode(); n; n = walker.nextNode()) nodes.push(n);
  for (const node of nodes) {
    const raw = node.nodeValue;
    const text = raw.trim().replace(/\s+/g, " ");
    if (!text) continue;
    const el = node.parentElement;
    // Names, titles and ratings stay as they are.
    if (el.closest("a.name, a.owner, a.person, .rating, .displayname") || el.matches("strong.name")) continue;
    const target = el.closest("a.target");
    if (target && !el.closest(".context")) continue;
    const secondary = el.closest("a.secondary");
    if (secondary) {
      // "his watchlist" -> "watchlist" (the "to" in front became "à"); a list's name stays.
      if (/^(his|her|their|your|my) watchlist$/i.test(text)) setText(node, raw.replace(text, "watchlist"));
      // The pronoun example: "à <his> watchlist" reads "à watchlist" whatever the pronoun.
      else if (el.id === "pronoun-possessive") setText(node, "");
      continue;
    }
    let to = null;
    const verbs = verbsPT(text);
    if (verbs) {
      to = verbs;
      // "liked <kyle’s> <★★ review of> <film>": "curtiu a crítica de <kyle> <★★ sobre> <film>".
      const next = el === p || !target ? nextElement(node) : null;
      if (next && next.matches("strong.name") && POSSESSIVE.test(next.textContent.trim())) {
        const t = nextElement(next);
        const ctx = t && t.matches("a.target") ? t.querySelector(".context") : null;
        const ctxText = ctx ? ctx.textContent.trim() : "";
        const kind = /review of$/.test(ctxText) ? "a crítica de" : /\/list\//.test(t?.getAttribute("href") || "") ? "a lista de" : "";
        if (kind) {
          to = `${verbs} ${kind}`;
          for (const n of next.childNodes) {
            if (n.nodeType === Node.TEXT_NODE && POSSESSIVE.test(n.nodeValue.trim())) setText(n, n.nodeValue.replace(/[’']s(\s*)$/, "$1"));
          }
        }
      }
    } else if (text === "to") {
      const next = nextElement(node);
      if (next && next.matches("a.secondary")) to = ownWatchlist(next) ? "à" : "à lista";
    } else if (text === "review of") {
      to = el.closest(".context")?.closest("a.target")?.previousElementSibling?.matches("strong.name") ? "sobre" : "a crítica de";
    } else if (/^(commented on|liked) (his|her|their|your) own review of$/.test(text)) {
      to = text.startsWith("liked") ? "curtiu a própria crítica de" : "comentou a própria crítica de";
    } else if (/^(.+) review of$/.test(text)) {
      const v = verbsPT(text.replace(/ review of$/, ""));
      if (v) to = `${v} a crítica de`;
    } else {
      to = translateFrom(raw, el);
      if (to !== null) {
        setText(node, to);
        continue;
      }
    }
    if (to !== null) setText(node, raw.replace(raw.trim(), to));
  }
}

// ---------- Attributes: tooltips, screen-reader labels, placeholders, image descriptions ----------
const ATTRS = ["title", "data-original-title", "aria-label", "placeholder", "alt"];
// A submit button shows its value attribute as its text. Only one with no name: a named one
// sends its value with the form.
const BUTTON_VALUE = "input[type=submit][value]:not([name]), input[type=button][value]:not([name])";
const ATTR_SELECTOR = ATTRS.map((a) => `[${a}]`).join(", ") + ", " + BUTTON_VALUE;
// The header's search boxes and Activity tooltip are set by addHeaderLinks; our own nodes are
// already Portuguese.
const ATTR_SKIP = "script, style, .js-review-body, .lbx-stream, .lbx-none, [data-lbx-placeholder], [data-lbx-title]";
const translatedAttrs = new Map(); // element -> Map(attribute -> English original)

// The attributes that can carry a name or a title, and the elements where they do: a cast or
// crew link, an avatar, a poster or its image, anything inside a title or member link.
const NAME_ATTR = new Set(["title", "data-original-title", "aria-label", "alt"]);
// Only the element that shows the name itself: a button inside a poster ("You watched this
// film") or a link to a review ("Read review") is still interface.
const NAME_HOLDERS = "img, a.text-slug, .avatar, .watchedstate-avatar, a.frame, .frame-title, .displayname";
function holdsName(el) {
  if (el.matches(NAME_HOLDERS)) return true;
  const a = el.closest("a[href]");
  // A member's own link (/<name>/) shows that member's name.
  return Boolean(a && a.hostname === location.hostname && /^\/[A-Za-z0-9_]+\/$/.test(a.pathname) &&
    !/^\/(films|lists|members|journal|activity|pro|about|settings|search|crew|news|apps)\/$/.test(a.pathname));
}

function translateAttr(el, name) {
  if (name === "value" && !el.matches(BUTTON_VALUE)) return;
  const value = el.getAttribute(name);
  if (!value || value.length > 200) return;
  // A data-html tooltip writes its no-break spaces as the "&nbsp;" entity.
  const to = translateFrom(value.replace(/&nbsp;/g, " "), el, NAME_ATTR.has(name) && holdsName(el));
  if (to === null || to === value || el.closest(ATTR_SKIP)) return;
  let saved = translatedAttrs.get(el);
  if (!saved) translatedAttrs.set(el, (saved = new Map()));
  saved.set(name, value);
  el.setAttribute(name, to);
}

function translateAttrs(el) {
  for (const name of ATTRS) if (el.hasAttribute(name)) translateAttr(el, name);
  if (el.matches(BUTTON_VALUE)) translateAttr(el, "value");
}

function translateTree(rootNode) {
  if (!settings.enabled || !settings.ptBR || !rootNode) return;
  if (rootNode.nodeType === Node.TEXT_NODE) return translateText(rootNode);
  if (rootNode.nodeType !== Node.ELEMENT_NODE) return;
  const walker = document.createTreeWalker(rootNode, NodeFilter.SHOW_TEXT);
  for (let n = walker.nextNode(); n; n = walker.nextNode()) translateNode(n);
  const summary = rootNode.closest(SUMMARY);
  if (summary) translateSummary(summary);
  else for (const s of rootNode.querySelectorAll(SUMMARY)) translateSummary(s);
  if (rootNode.matches(ATTR_SELECTOR)) translateAttrs(rootNode);
  for (const el of rootNode.querySelectorAll(ATTR_SELECTOR)) translateAttrs(el);
}

// One text node that changed or arrived alone: an activity line is read again whole.
function translateText(node) {
  const summary = node.parentElement?.closest(SUMMARY);
  if (summary) translateSummary(summary);
  else translateNode(node);
}

function untranslateAll() {
  for (const [node, original] of translated) if (node.isConnected) node.nodeValue = original;
  translated.clear();
  for (const [el, saved] of translatedAttrs) for (const [name, original] of saved) el.setAttribute(name, original);
  translatedAttrs.clear();
  for (const text of inserted) text.remove();
  inserted.length = 0;
}

const pageLang = document.documentElement.lang;
function applyLanguage() {
  if (settings.enabled && settings.ptBR) {
    document.documentElement.lang = "pt-BR";
    translateTree(document.body);
  } else {
    document.documentElement.lang = pageLang;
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
      if (r.type === "characterData") translateText(r.target);
      else if (r.type === "attributes") translateAttr(r.target, r.attributeName);
      else for (const n of r.addedNodes) translateTree(n);
    }
  });
  // Attributes too: React and Letterboxd's tooltip script rewrite title, aria-label and
  // data-original-title after the first paint.
  languageObserver.observe(document.body, {
    childList: true, subtree: true, characterData: true, attributes: true, attributeFilter: ATTRS,
  });
  applyLanguage();
}

// ---------- Letterboxd's tooltip under the page zoom ----------
// The twipsy script adds its target's unzoomed width to a zoomed position, so the tip landed
// off-centre (14px on a poster at 1.2). theme.css makes the tip's pixels screen pixels; here
// it is moved by what is left, measured against the element under the mouse.
let tipTarget = null;
let tipHit = null;
function onTipHover(e) {
  tipHit = e.target instanceof Element ? e.target : null;
  tipTarget = tipHit ? tipHit.closest("[data-original-title], [title]") : null;
}

function centreTip(tip) {
  if (!settings.enabled || !tipTarget || !tipTarget.isConnected) return;
  const left = parseFloat(tip.style.left);
  const top = parseFloat(tip.style.top);
  const b = tip.getBoundingClientRect();
  if (Number.isNaN(left) || Number.isNaN(top) || !b.width) return;
  let t = tipTarget.getBoundingClientRect();
  // An icon link can be a 0px-high box around its icon (the profile's search): aim at the icon.
  if ((!t.width || !t.height) && tipHit?.isConnected) t = tipHit.getBoundingClientRect();
  const gap = 2;
  // Above a target at the top of the window (the header's icons) it would open off screen.
  if (tip.classList.contains("above") && t.top - gap - b.height < 0) tip.classList.replace("above", "below");
  let dx = 0;
  let dy = 0;
  if (tip.classList.contains("above") || tip.classList.contains("below")) {
    dx = t.left + t.width / 2 - (b.left + b.width / 2);
    dy = tip.classList.contains("above") ? t.top - gap - b.bottom : t.bottom + gap - b.top;
  } else if (tip.classList.contains("left") || tip.classList.contains("right")) {
    dy = t.top + t.height / 2 - (b.top + b.height / 2);
    dx = tip.classList.contains("left") ? t.left - gap - b.right : t.right + gap - b.left;
  }
  if (Math.abs(dx) > 0.5) tip.style.left = left + dx + "px";
  if (Math.abs(dy) > 0.5) tip.style.top = top + dy + "px";
}

function startTipFix() {
  document.addEventListener("mouseover", onTipHover, true);
  // The script puts the tip on body and sets its position in the same task: this callback runs
  // right after, before the paint.
  new MutationObserver((records) => {
    for (const r of records) for (const n of r.addedNodes) {
      if (n.nodeType === Node.ELEMENT_NODE && n.classList.contains("twipsy")) centreTip(n);
    }
  }).observe(document.body, { childList: true });
}

function startUiExtras() {
  onScroll();
  window.addEventListener("scroll", onScroll, { passive: true });
  addHeaderLinks();
  startLanguage();
  // After the language observer, so a tip whose text gets translated is centred on its new width.
  startTipFix();
}

// Last, so every declaration above exists when a page that is already parsed calls onReady.
if (document.readyState === "loading") {
  document.addEventListener("DOMContentLoaded", onReady, { once: true });
} else {
  onReady();
}

applyZoom();
