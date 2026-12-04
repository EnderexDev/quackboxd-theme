// Quackboxd app: answers the live search's "film-details" message (extension/search.js), which
// on the desktop the extension's worker answers from TMDB. The app has no worker and no TMDB key,
// so both halves come from Letterboxd itself, same origin, with the user's own session:
// - the synopsis is the film page's meta description (English: Letterboxd has no other), read
//   only until it arrives, about 14 KB of a 340 KB page;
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

  // "" when the film has no description, null when the page did not answer.
  async function synopsis(slug) {
    const abort = new AbortController();
    try {
      const res = await fetch(`/film/${encodeURIComponent(slug)}/`, { credentials: "same-origin", signal: abort.signal });
      if (res.status === 404) return "";
      if (!res.ok || !res.body) return null;
      const reader = res.body.getReader();
      const text = new TextDecoder();
      let head = "";
      for (;;) {
        const { done, value } = await reader.read();
        if (done) break;
        head += text.decode(value, { stream: true });
        const m = head.match(/<meta name="description" content="([^"]*)"/);
        if (m) return decode(m[1]).trim();
        // The description sits in <head>: past it, the film has none.
        if (head.includes("</head>")) break;
      }
      return "";
    } catch (e) {
      return null;
    } finally {
      abort.abort();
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
        const id = p.id.replace(/^source-/, "");
        if (!id || seen.has(id)) continue;
        seen.add(id);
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

  async function details(msg) {
    const [overview, providers] = await Promise.all([synopsis(msg.slug), services(msg.slug)]);
    // Both failed: an error, so search.js asks again next time instead of caching nothing.
    if (overview === null && providers === null) return { error: "letterboxd" };
    return { slug: msg.slug, found: true, overview: overview || "", providers };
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
