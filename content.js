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
};

// Short words that only mean an interface string inside one part of the page, and pieces of a
// sentence Letterboxd splits across nodes, where every piece is translated or none.
// A scope is a CSS selector tested on the text's parent, or a function of it.
const MONTHS = { Jan: "jan", Feb: "fev", Mar: "mar", Apr: "abr", May: "mai", Jun: "jun", Jul: "jul",
  Aug: "ago", Sep: "set", Oct: "out", Nov: "nov", Dec: "dez" };
const onSettings = () => location.pathname.startsWith("/settings");
const PT_SCOPED = [
  ["#search-filter", {
    All: "Tudo", "Original Lists": "Listas originais", Stories: "Matérias",
    "Cast, Crew or Studios": "Elenco, equipe ou estúdios", "Members or HQs": "Membros ou HQs",
    "Journal articles": "Artigos do Jornal", "Podcast episodes": "Episódios de podcast",
    "Full-text search": "Busca no texto",
  }],
  [".all-link, .section-heading a", { All: "Tudo" }],
  [".js-film-availability-link", { All: "Todos os", services: "serviços" }],
  ["[data-component-class=MemberActivity], .popmenu", { Show: "Mostrar", your: "tua", activity: "atividade" }],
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
  ["a[href^='/films/genre/']", {
    Action: "Ação", Adventure: "Aventura", Animation: "Animação", Comedy: "Comédia", Crime: "Crime",
    Documentary: "Documentário", Drama: "Drama", Family: "Família", Fantasy: "Fantasia",
    History: "História", Horror: "Terror", Music: "Música", Mystery: "Mistério", Romance: "Romance",
    "Science Fiction": "Ficção científica", Thriller: "Suspense", "TV Movie": "Filme para TV",
    War: "Guerra", Western: "Faroeste",
  }],
  [".release-table-title, .release-table .type, .js-release-tab-label, .smenu-menu, .smenu", {
    Premiere: "Estreia", Date: "Data", Added: "Adicionado em",
  }],
  ["th, thead", {
    Count: "Quantidade", Month: "Mês", Day: "Dia", Film: "Filme", Released: "Lançamento",
    Rewatch: "Revisto", Review: "Crítica",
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
  }],
];
// Only text whose trimmed form is a key of some scope pays for the closest() calls.
const SCOPED_KEYS = new Set(PT_SCOPED.flatMap(([, dict]) => Object.keys(dict)));

const count = (one, many) => (m, n) => `${n} ${n === "1" ? one : many}`;
const PT_PATTERNS = [
  [/^Show (\d+) more$/, "Mostrar mais $1"],
  [/^([\d.,]+[KM]?)\s+likes?$/, count("curtida", "curtidas")],
  [/^(\d+)\s+mins?$/, "$1 min"],
  [/^(\d+)\s+mins?(\s+)More at$/, "$1 min$2Mais em"],
  [/^([\d.,]+[KM]?)\s+fans$/, "$1 fãs"],
  [/^There are ([\d,.]+) films\.$/, "Há $1 filmes."],
  [/^([\d,.]+)\s+films watched$/, "$1 filmes vistos"],
  [/^([\d.,]+[KM]?)\s+films?$/, count("filme", "filmes")],
  [/^([\d.,]+[KM]?)\s+reviews?$/, count("crítica", "críticas")],
  [/^([\d.,]+[KM]?)\s+lists?$/, count("lista", "listas")],
  [/^(\d+) out of 5$/, "$1 de 5"],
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
  [/^Star of (\d+) films?, including$/, (m, n) => `Atuou em ${n} ${n === "1" ? "filme" : "filmes"}, entre eles`],
];
// A label in front of text a person or the catalogue wrote (alternative titles, a search query,
// a story's source, a member's name): only the anchored label is replaced, the rest stays as is.
const PT_PREFIXES = [
  [/^Showing matches for /, "Resultados para "],
  [/^Alternative titles: /, "Títulos alternativos: "],
  [/^Original title: /, "Título original: "],
  [/^Also known as: /, "Também conhecido como: "],
  [/^Story by /, "Matéria de "],
  [/^Follow (?=\S)/, "Seguir ", ".button-text"],
  [/^Following (?=\S)/, "Seguindo ", ".button-text"],
];
const PT_SKIP =
  "script, style, textarea, input, select, [contenteditable], .review, .collapsible-text, " +
  ".frame-title, .headline-1, .title-1, .film-title-wrapper, " +
  ".displayname, .person-display-name, .list-title, .text-sluglist, .cast-list, .tag, a[href*='/tag/'], " +
  ".lbx-stream, .lbx-none";
const PT_INSIDE_SKIP = "a[href^='/films/genre/'], #has-cast-overflow, .sourcecategory, .collapsible-text .reveal";
const translated = new Map(); // text node -> its English original, to undo when switched off

function inScope(parent, scope) {
  return typeof scope === "function" ? scope(parent) : Boolean(parent.closest(scope));
}

function translateFrom(text, parent) {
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
  if (out === undefined && trimmed.length <= 80) {
    for (const [re, to] of PT_PATTERNS) if (re.test(trimmed)) {
      out = trimmed.replace(re, to);
      break;
    }
  }
  if (out === undefined && parent) {
    for (const [re, to, scope] of PT_PREFIXES) if (re.test(trimmed) && (!scope || inScope(parent, scope))) {
      out = trimmed.replace(re, to);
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
  // /list/new/ is the "Start a new list…" action, not a list's title.
  return Boolean(a && a.hostname === location.hostname && TITLE_LINK.test(a.pathname) && a.pathname !== "/list/new/");
}

function translateNode(node) {
  const parent = node.parentElement;
  if (!parent) return;
  // Letterboxd's own labels inside skipped blocks: a genre link (one of the fixed genres) in a
  // list of names, the cast list's "Show All…", a story's category in front of its blurb.
  if (!parent.matches(PT_INSIDE_SKIP)) {
    if (parent.closest(PT_SKIP)) return;
    // .body-text holds what people wrote (reviews, bios, list notes), except Letterboxd's own
    // footnotes and the settings page's help paragraphs.
    const body = parent.closest(".body-text");
    if (body && !body.matches(".footnote") && !onSettings()) return;
  }
  // A review's heading ("Review by <name>") is a link to the review: only its own label is
  // translated there (the name sits in .displayname, which is skipped).
  if (inTitleLink(parent) && !(parent.matches("a.context") && node.nodeValue.trim() === "Review by")) return;
  const to = translateFrom(node.nodeValue, parent);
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
