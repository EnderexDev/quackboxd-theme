// Quackboxd live search: results under the header's search field while typing, with the
// highlighted film's synopsis and where it streams in Portugal. On the desktop site, and in the
// Android app (html.lbx-app) where Letterboxd's mobile layout is used.
// Results come from Letterboxd's own film autocomplete (the one /films/ uses); synopsis and
// services come from the worker (TMDB, data from JustWatch), so without a TMDB key the list
// still works with Letterboxd's data alone. The app has no worker: its app-details.js answers
// the same message from Letterboxd's own pages.
// Wrapped in a function: content scripts share one scope, and content.js declares top-level names.
(() => {
  const DEFAULTS = { enabled: true, ptBR: true, myServices: [] };
  const LIMIT = 8;
  const MIN_CHARS = 2;
  const DEBOUNCE = 200;
  const DETAIL_DELAY = 120;
  const TMDB_LOGO = "https://image.tmdb.org/t/p/w92";
  const root = document.documentElement;
  // The app sets this class before any of its scripts run.
  const APP = root.classList.contains("lbx-app");

  const TEXT = {
    pt: {
      none: "Nenhum filme encontrado",
      failed: "A busca não respondeu ({cause}). Tenta de novo.",
      all: "Ver todos os resultados",
      where: "Onde ver em Portugal",
      nowhere: "Não está em streaming em Portugal.",
      noSynopsis: "Sem sinopse.",
      credit: "Dados: JustWatch",
      min: "min",
      label: "Resultados da busca",
      keyHint: "Sinopse em português: adicionar a chave do TMDB",
    },
    en: {
      none: "No films found",
      failed: "Search did not answer ({cause}). Try again.",
      all: "See all results",
      where: "Where to watch in Portugal",
      nowhere: "Not streaming in Portugal.",
      noSynopsis: "No synopsis.",
      credit: "Data: JustWatch",
      min: "min",
      label: "Search results",
      keyHint: "Add a TMDB key for synopses in Portuguese",
    },
  };

  let settings = { ...DEFAULTS };
  try {
    const mirrored = JSON.parse(localStorage.getItem("lbx-settings") || "null");
    if (mirrored && typeof mirrored === "object") {
      for (const key of Object.keys(DEFAULTS)) if (key in mirrored) settings[key] = mirrored[key];
    }
  } catch {}

  const t = (key) => TEXT[settings.ptBR ? "pt" : "en"][key];
  const lang = () => (settings.ptBR ? "pt-BR" : "en-US");
  const active = () => settings.enabled && !root.classList.contains("lbx-off") && (APP || !root.classList.contains("mobile"));
  const mine = () => new Set((Array.isArray(settings.myServices) ? settings.myServices : []).map(Number));

  // ---------- Data ----------

  const resultCache = new Map(); // query -> films
  const posterCache = new Map(); // slug -> Promise<url | "">
  const detailCache = new Map(); // slug|lang -> Promise<details | null>
  let noKey = false;
  let keyGen = 0; // bumped when the TMDB key changes
  const CACHE_MAX = 60;

  // Insertion-ordered maps: past the cap, the oldest entry goes.
  function remember(map, key, value) {
    map.set(key, value);
    if (map.size > CACHE_MAX) map.delete(map.keys().next().value);
  }

  // Drops an entry only while it is still the same request: a newer one under the key stays.
  function forget(map, key, value) {
    if (map.get(key) === value) map.delete(key);
  }

  async function searchFilms(q, signal) {
    const key = q.toLowerCase();
    if (resultCache.has(key)) return resultCache.get(key);
    const url = `${location.origin}/s/autocompletefilm?q=${encodeURIComponent(q)}&limit=${LIMIT}`;
    const res = await fetch(url, { credentials: "same-origin", signal });
    if (!res.ok) throw new Error(`autocomplete-${res.status}`);
    const json = await res.json();
    const films = (Array.isArray(json && json.data) ? json.data : [])
      .filter((d) => d && typeof d.slug === "string" && d.slug)
      .slice(0, LIMIT)
      .map((d) => ({
        slug: d.slug,
        name: String(d.name || ""),
        original: d.originalName ? String(d.originalName) : "",
        year: Number(d.releaseYear) || 0,
        runtime: Number(d.runTime) || 0,
        directors: (Array.isArray(d.directors) ? d.directors : []).map((x) => x && x.name).filter(Boolean).map(String),
      }));
    remember(resultCache, key, films);
    return films;
  }

  // The poster LazyPoster would load: Letterboxd answers its URL as JSON (70px wide, 2x is 140px).
  function posterFor(slug) {
    if (!posterCache.has(slug)) {
      const p = fetch(`${location.origin}/film/${encodeURIComponent(slug)}/poster/std/70/`, { credentials: "same-origin" })
        .then((r) => {
          if (!r.ok) throw new Error(`poster-${r.status}`);
          return r.json();
        })
        .then((j) => j.url2x || j.url || "")
        .catch(() => {
          forget(posterCache, slug, p); // a passing failure is asked again next time
          return "";
        });
      remember(posterCache, slug, p);
    }
    return posterCache.get(slug);
  }

  function send(msg) {
    return new Promise((resolve) => {
      try {
        chrome.runtime.sendMessage(msg, (res) => {
          if (chrome.runtime.lastError) resolve({ error: chrome.runtime.lastError.message });
          else resolve(res || {});
        });
      } catch (e) {
        resolve({ error: String(e && e.message) });
      }
    });
  }

  function detailsFor(film) {
    const key = `${film.slug}|${lang()}`;
    if (!detailCache.has(key)) {
      const gen = keyGen;
      const p = send({ type: "film-details", slug: film.slug, name: film.name, year: film.year, lang: lang() }).then((res) => {
        // An answer sent before the key changed says nothing about the new key.
        if ((res.error === "no-key" || res.error === "bad-key") && gen === keyGen) noKey = true;
        if (res.error) {
          forget(detailCache, key, p); // a passing error (offline, 429) is asked again next time
          return null;
        }
        return res;
      });
      remember(detailCache, key, p);
    }
    return detailCache.get(key);
  }

  // ---------- UI ----------

  let input = null;
  let box = null;
  let list = null;
  let detail = null;
  let films = [];
  let query = "";
  let index = -1; // the film the detail panel shows
  let chosen = false; // true once the arrows picked a film: Enter then opens it
  let open = false;
  let failed = false; // the last search failed (offline, 429, 5xx)
  let stale = false; // the text changed and the shown results are for the old text
  let seq = 0;
  let typeTimer = 0;
  let detailTimer = 0;
  let abort = null;

  function el(tag, cls, text) {
    const n = document.createElement(tag);
    if (cls) n.className = cls;
    if (text !== undefined) n.textContent = text;
    return n;
  }

  const filmUrl = (slug) => `/film/${encodeURIComponent(slug)}/`;
  const allUrl = (q) => `/search/${encodeURIComponent(q)}/`;

  function build() {
    box = el("div", "lbx-ls");
    box.id = "lbx-ls";
    box.setAttribute("role", "listbox");
    list = el("div", "lbx-ls-list");
    detail = el("div", "lbx-ls-detail");
    box.append(list, detail);
    // Only a real pointer move previews a row: the arrows scroll the list under a resting
    // pointer, and Chrome then sends hover events that would undo the keyboard's pick.
    let lastX = -1;
    let lastY = -1;
    list.addEventListener("mousemove", (e) => {
      // A tap sends a mousemove too: on a phone the top film keeps the detail card.
      if (APP) return;
      if (e.clientX === lastX && e.clientY === lastY) return;
      lastX = e.clientX;
      lastY = e.clientY;
      const row = e.target.closest(".lbx-ls-row");
      if (!row) return;
      // Any real mouse move over the rows hands Enter back to the search page.
      if (Number(row.dataset.i) !== index) select(Number(row.dataset.i), false);
      else if (chosen) {
        chosen = false;
        markActive();
      }
    });
    box.addEventListener("pointerdown", (e) => {
      // Keeps the focus in the field; links still open on click.
      if (!e.target.closest("a")) e.preventDefault();
    });
    document.body.append(box);
  }

  // The page is scaled with CSS zoom on <html>: rects come in screen pixels, fixed positions in
  // CSS pixels, so the field's rect is divided by the scale before it places the dropdown.
  function place() {
    if (!box || !input) return;
    const r = input.getBoundingClientRect();
    const scale = input.offsetWidth ? r.width / input.offsetWidth : 1;
    // vw and vh inside a zoomed page are not the window's size, so the limits are set here.
    const viewW = document.documentElement.clientWidth / scale;
    const viewH = window.innerHeight / scale;
    if (APP) {
      // A sheet as wide as the window (mobile.css), from under the field down to the keyboard.
      const top = r.bottom / scale + 8;
      box.style.top = `${Math.round(top)}px`;
      box.style.maxHeight = `${Math.floor(Math.max(0, viewH - top - 8))}px`;
      return;
    }
    box.style.maxWidth = `${Math.floor(viewW - 32)}px`;
    const width = box.offsetWidth;
    const right = r.right / scale;
    const top = r.bottom / scale + 10;
    const left = Math.max(16, Math.min(right - width, viewW - width - 16));
    box.style.left = `${Math.round(left)}px`;
    box.style.top = `${Math.round(top)}px`;
    // Never past the window's bottom; never negative (the browser would ignore it). The field
    // sits in the sticky header at the top, so there is no room above to flip into.
    box.style.maxHeight = `${Math.floor(Math.max(0, Math.min(560, viewH - top - 16)))}px`;
  }

  function show() {
    if (!box) build();
    box.setAttribute("aria-label", t("label"));
    place();
    if (!open) {
      open = true;
      // One frame in the closed state first, so the fade and slide run.
      requestAnimationFrame(() => box && open && box.classList.add("lbx-ls-open"));
    }
    input.setAttribute("aria-expanded", "true");
  }

  function close() {
    seq++; // a search still in flight must not open the dropdown again
    open = false;
    chosen = false;
    // The text the list was made for is set again by the next search; a list reopened on focus
    // for that same text is current, never faded.
    stale = false;
    if (box) box.classList.remove("lbx-ls-stale");
    clearTimeout(typeTimer);
    clearTimeout(detailTimer);
    if (abort) abort.abort();
    if (box) box.classList.remove("lbx-ls-open");
    if (input) input.setAttribute("aria-expanded", "false");
  }

  function metaLine(film) {
    const parts = [];
    if (film.year) parts.push(String(film.year));
    if (film.directors.length) parts.push(film.directors.slice(0, 2).join(", "));
    return parts.join(" · ");
  }

  function renderList() {
    list.textContent = "";
    box.classList.toggle("lbx-ls-empty", !films.length);
    box.classList.toggle("lbx-ls-stale", stale);
    if (!films.length) {
      list.append(el("div", "lbx-ls-none", failed ? t("failed").replace("{cause}", failed) : t("none")));
      detail.textContent = "";
    }
    films.forEach((film, i) => {
      const row = el("a", "lbx-ls-row");
      row.href = filmUrl(film.slug);
      row.id = `lbx-ls-${i}`;
      row.setAttribute("role", "option");
      row.dataset.i = String(i);
      const thumb = el("span", "lbx-ls-thumb");
      posterFor(film.slug).then((url) => {
        if (!url) return;
        const img = el("img");
        img.alt = "";
        img.src = url;
        img.onload = () => thumb.classList.add("lbx-ls-loaded");
        thumb.append(img);
      });
      const text = el("span", "lbx-ls-text");
      const title = el("span", "lbx-ls-title", film.name);
      const meta = el("span", "lbx-ls-meta", metaLine(film));
      text.append(title, meta);
      row.append(thumb, text);
      list.append(row);
    });
    const more = el("a", "lbx-ls-all");
    more.href = allUrl(input.value.trim() || query);
    more.append(el("span", "", t("all")), el("kbd", "", "Enter"));
    list.append(more);
    markActive();
  }

  function markActive() {
    for (const row of list.querySelectorAll(".lbx-ls-row")) {
      const on = Number(row.dataset.i) === index;
      row.classList.toggle("lbx-ls-active", on);
      row.classList.toggle("lbx-ls-chosen", on && chosen);
      row.setAttribute("aria-selected", String(on && chosen));
    }
    // The Enter hint belongs to "see all" only while no film is picked: then Enter opens the film.
    box.classList.toggle("lbx-ls-picking", chosen);
    if (chosen && index >= 0) input.setAttribute("aria-activedescendant", `lbx-ls-${index}`);
    else input.removeAttribute("aria-activedescendant");
  }

  // The arrows pick a film for Enter; the mouse only previews it, so Enter never opens a film
  // the pointer happened to cross.
  function select(i, byKeyboard) {
    if (!films.length || stale) return;
    index = (i + films.length) % films.length;
    chosen = byKeyboard;
    markActive();
    if (byKeyboard) list.querySelector(`#lbx-ls-${index}`)?.scrollIntoView({ block: "nearest" });
    clearTimeout(detailTimer);
    detailTimer = setTimeout(() => renderDetail(films[index]), DETAIL_DELAY);
  }

  function renderDetail(film) {
    if (!film) return;
    detail.textContent = "";
    detail.dataset.slug = film.slug;

    const head = el("a", "lbx-ls-head");
    head.href = filmUrl(film.slug);
    const poster = el("span", "lbx-ls-poster");
    posterFor(film.slug).then((url) => {
      if (!url) return;
      const img = el("img");
      img.alt = "";
      img.src = url;
      img.onload = () => poster.classList.add("lbx-ls-loaded");
      poster.append(img);
    });
    const info = el("span", "lbx-ls-info");
    info.append(el("span", "lbx-ls-dtitle", film.name));
    if (film.original && film.original !== film.name) info.append(el("span", "lbx-ls-orig", film.original));
    const facts = [film.year || "", film.runtime ? `${film.runtime} ${t("min")}` : ""].filter(Boolean).join(" · ");
    if (facts) info.append(el("span", "lbx-ls-facts", facts));
    if (film.directors.length) info.append(el("span", "lbx-ls-dir", film.directors.slice(0, 2).join(", ")));
    head.append(poster, info);
    detail.append(head);

    if (noKey) return;
    const body = el("div", "lbx-ls-body lbx-ls-loading");
    body.append(el("p", "lbx-ls-synopsis"));
    detail.append(body);

    detailsFor(film).then((d) => {
      if (detail.dataset.slug !== film.slug) return;
      if (!d) {
        body.remove();
        return;
      }
      body.classList.remove("lbx-ls-loading");
      body.textContent = "";
      body.append(el("p", "lbx-ls-synopsis", d.overview || t("noSynopsis")));
      // The app without a TMDB key: the link opens its key dialog (MainActivity.askTmdbKey).
      if (APP && d.keyHint) {
        const hint = el("a", "lbx-ls-keyhint", t("keyHint"));
        hint.href = "/__quackboxd/tmdb-key";
        body.append(hint);
      }
      if (!d.found) return;
      const where = el("div", "lbx-ls-where");
      where.append(el("span", "lbx-ls-label", t("where")));
      // null: TMDB failed for the services, so nothing is said rather than a false "not streaming".
      if (!Array.isArray(d.providers)) {
        detailCache.delete(`${film.slug}|${lang()}`);
        return;
      }
      const providers = d.providers;
      if (!providers.length) {
        where.append(el("span", "lbx-ls-nowhere", t("nowhere")));
      } else {
        const mineSet = mine();
        const sorted = [...providers].sort((a, b) => Number(mineSet.has(Number(b.id))) - Number(mineSet.has(Number(a.id))));
        const logos = el("span", "lbx-ls-logos");
        for (const p of sorted.slice(0, 8)) {
          const logo = el("span", "lbx-ls-logo");
          if (mineSet.has(Number(p.id))) logo.classList.add("lbx-ls-mine");
          logo.title = p.name;
          if (p.logo) {
            const img = el("img");
            img.alt = p.name;
            // A TMDB path from the worker, or a whole URL from the app's Letterboxd data.
            img.src = /^https?:\/\//.test(p.logo) ? p.logo : TMDB_LOGO + p.logo;
            logo.append(img);
          } else {
            // TMDB has no logo for this service: its initials instead of a broken image.
            logo.classList.add("lbx-ls-logo-text");
            logo.textContent = String(p.name || "?").replace(/[^A-Za-z0-9 ]/g, "").split(/\s+/).filter(Boolean).slice(0, 2).map((w) => w[0]).join("").toUpperCase() || "?";
          }
          logos.append(logo);
        }
        where.append(logos);
        const credit = el("a", "lbx-ls-credit", t("credit"));
        credit.href = "https://www.justwatch.com/pt";
        credit.target = "_blank";
        credit.rel = "noopener";
        where.append(credit);
      }
      body.append(where);
    });
  }

  // Why a search failed, short, shown after the message so a screenshot says it: the HTTP status,
  // "rede" when no answer came, "json" when the answer was not the autocomplete's.
  function failCause(e) {
    const status = /^autocomplete-(\d+)$/.exec((e && e.message) || "");
    if (status) return status[1];
    return e && e.name === "SyntaxError" ? "json" : "rede";
  }

  async function run(q, retried) {
    const mySeq = ++seq;
    if (abort) abort.abort();
    abort = new AbortController();
    let found;
    let error = false;
    try {
      found = await searchFilms(q, abort.signal);
    } catch (e) {
      if (e && e.name === "AbortError") return;
      console.warn("[Quackboxd] search failed", q, e && e.message);
      // One retry after a moment (a passing network drop or a burst limit) before saying so.
      if (!retried) {
        await new Promise((r) => setTimeout(r, 800));
        if (mySeq === seq && active() && input.value.trim() === q) run(q, true);
        return;
      }
      // Offline, 429, 5xx or a bad answer: said as such, never as "no films found".
      found = [];
      error = failCause(e);
    }
    if (mySeq !== seq || !active() || input.value.trim() !== q) return;
    films = found;
    failed = error;
    stale = false;
    query = error ? "" : q; // a failed search is tried again on the next focus
    index = films.length ? 0 : -1;
    chosen = false;
    show();
    renderList();
    if (films.length) renderDetail(films[0]);
    place();
  }

  function onInput() {
    if (!active()) return;
    const q = input.value.trim();
    clearTimeout(typeTimer);
    if (q.length < MIN_CHARS) {
      close();
      return;
    }
    // The results on screen belong to the old text until the new ones arrive: dimmed, no
    // picking and no clicks, and Enter goes to the search page for the new text.
    // Back to the text the list shows: it is current again.
    if (open && q === query && stale) {
      stale = false;
      box.classList.remove("lbx-ls-stale");
      const more = list.querySelector(".lbx-ls-all");
      if (more) more.href = allUrl(q);
    }
    if (open && q !== query) {
      stale = true;
      chosen = false;
      box.classList.add("lbx-ls-stale");
      markActive();
      const more = list.querySelector(".lbx-ls-all");
      if (more) more.href = allUrl(q);
    }
    typeTimer = setTimeout(() => run(q), DEBOUNCE);
  }

  function onKeyDown(e) {
    if (!active()) return;
    // Escape also cancels a search still waiting to open the dropdown for the first time.
    if (!open) {
      if (e.key === "Escape" || e.key === "Enter") close();
      return;
    }
    if (e.key === "ArrowDown" || e.key === "ArrowUp") {
      if (!films.length || stale) return;
      e.preventDefault();
      const step = e.key === "ArrowDown" ? 1 : -1;
      select(chosen ? index + step : step > 0 ? 0 : films.length - 1, true);
    } else if (e.key === "Escape") {
      e.preventDefault();
      close();
    } else if (e.key === "Enter") {
      // Enter with a film picked by the arrows opens it; otherwise Letterboxd's search page runs.
      if (chosen && !stale && films[index]) {
        e.preventDefault();
        e.stopPropagation();
        location.href = filmUrl(films[index].slug);
      } else close();
    } else if (e.key === "Tab") close();
  }

  function onFocus() {
    if (!active()) return;
    const q = input.value.trim();
    if (q.length >= MIN_CHARS) {
      if (q === query && films) {
        show();
        renderList();
        if (index >= 0) renderDetail(films[index]);
      } else onInput();
    }
  }

  function attach() {
    const field = document.getElementById("search-q");
    if (!field || field === input) return;
    input = field;
    // The browser's own history list for name="q" would open over the results.
    input.setAttribute("autocomplete", "off");
    input.setAttribute("aria-autocomplete", "list");
    input.setAttribute("aria-controls", "lbx-ls");
    input.addEventListener("input", onInput);
    input.addEventListener("keydown", onKeyDown, true);
    input.addEventListener("focus", onFocus);
  }

  document.addEventListener(
    "pointerdown",
    (e) => {
      // Also while closed: a search still waiting for its first answer is cancelled.
      if (!input) return;
      if (box && box.contains(e.target)) return;
      if (input.contains(e.target)) return;
      close();
    },
    true
  );

  let placeFrame = 0;
  const replace = () => {
    if (!open || placeFrame) return;
    placeFrame = requestAnimationFrame(() => {
      placeFrame = 0;
      place();
    });
  };
  window.addEventListener("resize", replace, { passive: true });
  window.addEventListener("scroll", replace, { passive: true });
  // The field grows on focus (a CSS transition) and the bar shrinks on scroll.
  document.addEventListener("transitionend", replace, true);

  function applySettings() {
    if (!active()) close();
    // An empty or failed list has text too ("no films", "see all"): it follows the language.
    if (box && open) {
      renderList();
      if (index >= 0) renderDetail(films[index]);
    }
  }

  try {
    chrome.storage.sync.get(DEFAULTS, (stored) => {
      settings = { ...DEFAULTS, ...stored };
      applySettings();
    });
    chrome.storage.onChanged.addListener((changes, area) => {
      if (area === "local" && changes.tmdbKey) {
        keyGen++;
        noKey = false;
        detailCache.clear();
      }
      if (area !== "sync") return;
      for (const [key, { newValue }] of Object.entries(changes)) {
        if (key in DEFAULTS) settings[key] = newValue === undefined ? DEFAULTS[key] : newValue;
      }
      if (changes.ptBR) detailCache.clear();
      applySettings();
    });
  } catch {}

  if (document.readyState === "loading") document.addEventListener("DOMContentLoaded", attach, { once: true });
  else attach();
})();
