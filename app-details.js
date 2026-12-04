// Quackboxd app: answers the live search's "film-details" message (extension/search.js), which
// on the desktop the extension's worker answers from TMDB. The app has no worker, so:
// - the synopsis is TMDB's in Portuguese, asked through the app (it holds the key, the page never
//   sees it), for the TMDB id read from the film page; without a key, or when TMDB has no
//   Portuguese text, the film page's English description, with keyHint set when the key is
//   missing so the card offers to add it;
// - the services are the film page's "Where to watch" panel (JustWatch's data), kept to the ones
//   in Portugal with a streaming option, as the desktop's TMDB list is.
// The answer has the worker's shape: { found, overview, providers: [{ id, name, logo }] }, with
// providers null when the panel failed (search.js then says nothing instead of "not streaming").
// It wraps the shim's chrome.runtime.sendMessage for that one message; every other message still
// goes to the shim. Runs in the app's injected script, after app-shim.js, in the same scope.
(() => {
  const base = chrome.runtime.sendMessage;
  const COUNTRY = "PT";
  const STREAM = /(^|\s)-(stream|free|ads)(\s|$)/;

  const decode = (html) => {
    const t = document.createElement("textarea");
    t.innerHTML = html;
    return t.value;
  };

  // The film page's English description and its TMDB id, read only as far as the id (about
  // 50 KB of a 340 KB page). { text: "" } when the film has none, null when the page did not answer.
  const PAGE_MAX = 200000;
  async function filmPage(slug) {
    const abort = new AbortController();
    try {
      const res = await fetch(`/film/${encodeURIComponent(slug)}/`, { credentials: "same-origin", signal: abort.signal });
      if (res.status === 404) return { text: "" };
      if (!res.ok || !res.body) return null;
      const reader = res.body.getReader();
      const decoder = new TextDecoder();
      let html = "";
      for (;;) {
        const { done, value } = await reader.read();
        if (done) break;
        const chunk = decoder.decode(value, { stream: true });
        html += chunk;
        // Only the new text is searched, with enough before it for a tag cut in two; the read
        // goes on to the end of the id's tag, which also holds data-tmdb-type in any order.
        if (/data-tmdb-id="\d+"[^>]*>/.test(html.slice(-(chunk.length + 300))) || html.length > PAGE_MAX) break;
      }
      const desc = html.match(/<meta name="description" content="([^"]*)"/);
      const id = html.match(/data-tmdb-id="(\d+)"/);
      const type = html.match(/data-tmdb-type="(\w+)"/);
      return {
        text: desc ? decode(desc[1]).trim() : "",
        id: id ? id[1] : "",
        type: type && type[1] === "tv" ? "tv" : "movie",
      };
    } catch (e) {
      return null;
    } finally {
      abort.abort();
    }
  }

  // The synopsis in Portuguese, from TMDB through the app (MainActivity.tmdbProxy, which holds
  // the key). { noKey } when the app has no key or TMDB refused it; null on any other failure,
  // including an older APK without the proxy (Letterboxd then answers 404).
  async function tmdbOverview(page, lang) {
    if (!page || !page.id) return null;
    try {
      const res = await fetch(`/__quackboxd/tmdb/${page.type}/${page.id}?language=${lang}`, { credentials: "omit" });
      const type = res.headers.get("content-type") || "";
      if (!type.includes("application/json")) return null;
      const body = await res.json();
      if (res.status === 401) return { noKey: true };
      return res.ok && typeof body.overview === "string" ? { text: body.overview.trim() } : null;
    } catch (e) {
      return null;
    }
  }

  async function services(slug) {
    try {
      const res = await fetch(`/csi/film/${encodeURIComponent(slug)}/availability/?esiAllowUser=true&esiAllowCountry=true`, {
        credentials: "same-origin",
      });
      if (!res.ok) return null;
      // DOMParser runs no script and loads no image.
      const doc = new DOMParser().parseFromString(await res.text(), "text/html");
      const seen = new Set();
      const list = [];
      for (const p of doc.querySelectorAll("p.service")) {
        const locale = (p.querySelector(".locale") || {}).textContent;
        if (!locale || locale.trim() !== COUNTRY) continue;
        if (![...p.querySelectorAll(".options a.link")].some((a) => STREAM.test(a.className))) continue;
        const slug = p.id.replace(/^source-/, "");
        if (!slug || seen.has(slug)) continue;
        seen.add(slug);
        // The TMDB provider id, the kind myServices holds, by content.js's own rule; the slug
        // when it has none, so the logo still shows (it just never counts as one of his).
        const id = (typeof self.lbxProviderIdOf === "function" && self.lbxProviderIdOf(p)) || slug;
        const img = p.querySelector(".brand img");
        list.push({
          id,
          name: ((p.querySelector(".name") || {}).textContent || id).trim(),
          logo: img ? img.getAttribute("src") || "" : "",
        });
      }
      return list;
    } catch (e) {
      return null;
    }
  }

  async function synopsis(slug, lang) {
    const page = await filmPage(slug);
    if (lang !== "pt-BR") return { text: page && page.text };
    const pt = await tmdbOverview(page, lang);
    // TMDB without a Portuguese text answers "": Letterboxd's English one stays.
    if (pt && pt.text) return { text: pt.text };
    return { text: page && page.text, keyHint: Boolean(pt && pt.noKey) };
  }

  async function details(msg) {
    const [overview, providers] = await Promise.all([synopsis(msg.slug, msg.lang), services(msg.slug)]);
    // The film page did not answer: an error, so search.js asks again next time instead of
    // keeping "no synopsis" for the session (it caches every answer that is not an error).
    if (overview.text == null) return { error: "letterboxd" };
    return { slug: msg.slug, found: true, overview: overview.text || "", providers, keyHint: overview.keyHint || false };
  }

  chrome.runtime.sendMessage = function (msg, cb) {
    if (!msg || msg.type !== "film-details" || typeof msg.slug !== "string" || !msg.slug) return base.apply(this, arguments);
    const answer = details(msg);
    if (typeof cb !== "function") return answer;
    answer.then((res) => {
      chrome.runtime.lastError = undefined;
      cb(res);
    });
    return undefined;
  };
})();
