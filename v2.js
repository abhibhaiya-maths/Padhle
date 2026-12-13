/* =====================================================================
   PADHLE INDIA — v2 behaviour
   1. Nav: active-section indicator + scrolled state, mobile dock highlight
   2. Lead source tracking (where did this visitor come from?)
   3. CMS: apply card edits saved from /admin (Firestore "site_content")
   Nothing here is required for the page to work: every part fails quietly.
   ===================================================================== */
(function () {
  "use strict";

  /* ---------------- 2. LEAD SOURCE (first touch, kept 90 days) ---------------- */
  var SRC_KEY = "pi_src_v1";
  function channelFrom(utmSource, refHost) {
    var s = (utmSource || refHost || "").toLowerCase();
    if (!s) return "Direct";
    if (/google/.test(s)) return "Google";
    if (/bing|duckduckgo|yahoo/.test(s)) return "Other search";
    if (/instagram|ig\b/.test(s)) return "Instagram";
    if (/youtube|youtu\.be/.test(s)) return "YouTube";
    if (/t\.me|telegram/.test(s)) return "Telegram";
    if (/whatsapp|wa\.me/.test(s)) return "WhatsApp";
    if (/facebook|fb\b/.test(s)) return "Facebook";
    if (/unacademy/.test(s)) return "Unacademy";
    if (/padhleindia|localhost|vercel\.app/.test(s)) return "Direct";
    return utmSource ? utmSource : refHost;
  }
  function captureSource() {
    try {
      var saved = JSON.parse(localStorage.getItem(SRC_KEY) || "null");
      var now = Date.now();
      var q = new URLSearchParams(location.search);
      var hasUtm = q.get("utm_source") || q.get("ref");
      if (saved && !hasUtm && now - saved.ts < 90 * 864e5) return saved;
      var refHost = "";
      try { refHost = document.referrer ? new URL(document.referrer).hostname.replace(/^www\./, "") : ""; } catch (e) {}
      if (/padhleindia\.com$/.test(refHost)) refHost = "";
      var utmSource = q.get("utm_source") || q.get("ref") || "";
      var data = {
        channel: channelFrom(utmSource, refHost),
        utm_source: utmSource,
        utm_medium: q.get("utm_medium") || "",
        utm_campaign: q.get("utm_campaign") || "",
        referrer: refHost,
        landing: location.pathname + location.hash,
        device: /Mobi|Android|iPhone/i.test(navigator.userAgent) ? "Mobile" : "Desktop",
        ts: now
      };
      localStorage.setItem(SRC_KEY, JSON.stringify(data));
      return data;
    } catch (e) { return { channel: "Unknown" }; }
  }
  var SRC = captureSource();
  // Called by every lead form when it saves to Firestore.
  window.__piSource = function () {
    return {
      channel: SRC.channel || "Unknown",
      utm_source: SRC.utm_source || "",
      utm_medium: SRC.utm_medium || "",
      utm_campaign: SRC.utm_campaign || "",
      referrer: SRC.referrer || "",
      landing: SRC.landing || "",
      device: SRC.device || ""
    };
  };

  /* ---------------- 1. NAV ---------------- */
  function initNav() {
    var nav = document.getElementById("v2-nav");
    var links = Array.prototype.slice.call(document.querySelectorAll(".v2-navlink"));
    var indicator = document.querySelector(".v2-indicator");
    var dockLinks = Array.prototype.slice.call(document.querySelectorAll("#v2-dock a[href^='#']"));
    if (!nav) return;

    function moveIndicator(el) {
      if (!indicator || !el || !el.offsetParent) { if (indicator) indicator.style.opacity = "0"; return; }
      indicator.style.width = el.offsetWidth + "px";
      indicator.style.transform = "translateX(" + el.offsetLeft + "px)";
      indicator.style.opacity = "1";
    }
    function setActive(id) {
      var hit = null;
      links.forEach(function (a) {
        var on = a.getAttribute("data-nav") === id;
        a.classList.toggle("is-active", on);
        if (on) { hit = a; a.setAttribute("aria-current", "true"); } else a.removeAttribute("aria-current");
      });
      moveIndicator(hit);
      dockLinks.forEach(function (a) { a.classList.toggle("is-active", a.getAttribute("href") === "#" + id); });
    }
    var ids = links.map(function (a) { return a.getAttribute("data-nav"); });
    var targets = ids.map(function (id) {
      return id === "home" ? document.querySelector("section.min-h-screen") : document.getElementById(id);
    });

    var ticking = false;
    function onScroll() {
      if (ticking) return; ticking = true;
      requestAnimationFrame(function () {
        ticking = false;
        nav.classList.toggle("is-scrolled", window.scrollY > 24);
        document.documentElement.classList.toggle("v2-scrolled", window.scrollY > 24);
        var line = window.innerHeight * 0.35, current = "home";
        targets.forEach(function (t, i) {
          if (t && t.getBoundingClientRect().top <= line) current = ids[i];
        });
        setActive(current);
      });
    }
    window.addEventListener("scroll", onScroll, { passive: true });
    window.addEventListener("resize", onScroll);
    window.addEventListener("load", onScroll);
    onScroll();
  }

  /* ---------------- 3. CMS OVERRIDES ---------------- */
  var FB_VER = "10.8.0";
  var FB_CONFIG = {
    apiKey: "AIzaSyDOIDBbvA0zLmCCyxjWE7vi1TjQi7hDjh0",
    authDomain: "padhle-india.firebaseapp.com",
    projectId: "padhle-india"
  };

  function setField(el, field, val) {
    if (val == null || val === "") return;
    if (field === "img") { el.removeAttribute("onerror"); el.src = val; }
    else if (field === "link") el.href = val;
    else el.textContent = val;
  }
  function applyCard(card, data) {
    if (data.hidden) { card.style.display = "none"; return; }
    card.style.display = "";
    ["title", "desc", "tag", "img", "link"].forEach(function (f) {
      if (!(f in data)) return;
      if (f === "link" && card.hasAttribute("data-cms-self")) { setField(card, "link", data.link); return; }
      var el = card.querySelector('[data-cms="' + f + '"]');
      if (el) setField(el, f, data[f]);
    });
  }
  function applyGroup(group, doc) {
    var wrap = document.querySelector('[data-cms-group="' + group + '"]');
    if (!wrap || !doc || !Array.isArray(doc.items)) return;
    var cards = Array.prototype.slice.call(wrap.querySelectorAll(":scope > [data-cms-id]"));
    if (!cards.length) return;
    var template = cards[cards.length - 1];
    doc.items.forEach(function (item, i) {
      var card = cards[i];
      if (!card) { // admin added a new card: clone the last one as a template
        card = template.cloneNode(true);
        card.setAttribute("data-cms-id", group + "-" + (i + 1));
        card.style.transitionDelay = "";
        wrap.appendChild(card);
      }
      card.classList.remove("gs-reveal");
      card.style.opacity = ""; card.style.transform = "";
      applyCard(card, item || {});
    });
    // cards beyond the saved list are removed from view
    cards.slice(doc.items.length).forEach(function (c) { c.style.display = "none"; });
  }
  function applyFeatured(doc) {
    var list = window.__featuredVideos;
    if (!doc || !Array.isArray(doc.items) || !Array.isArray(list)) return;
    var next = doc.items.filter(function (v) { return v && !v.hidden && v.url && v.title; });
    if (!next.length) return;
    list.length = 0;
    next.forEach(function (v) {
      list.push({ title: v.title, url: v.url, tag: v.tag || "", badge: v.badge || "", duration: "", views: v.views || "", thumb: v.img || "" });
    });
    if (typeof window.renderFeaturedVideos === "function") window.renderFeaturedVideos();
  }

  function loadCMS() {
    var base = "https://www.gstatic.com/firebasejs/" + FB_VER + "/";
    Promise.all([import(base + "firebase-app.js"), import(base + "firebase-firestore.js")])
      .then(function (m) {
        var appMod = m[0], fs = m[1];
        var app = appMod.getApps().length ? appMod.getApp() : appMod.initializeApp(FB_CONFIG);
        var db = fs.getFirestore(app);
        return fs.getDocs(fs.collection(db, "site_content"));
      })
      .then(function (snap) {
        snap.forEach(function (d) {
          var data = d.data();
          if (d.id === "featured_videos") applyFeatured(data);
          else applyGroup(d.id, data);
        });
        if (window.lucide && window.lucide.createIcons) window.lucide.createIcons();
      })
      .catch(function (e) { console.warn("[cms] using built-in content:", e && e.message); });
  }

  window.__piCMS = { applyGroup: applyGroup, applyFeatured: applyFeatured };

  /* ---------------- 4. CHAT TEASER: auto-close at the very bottom of the page ---------------- */
  // The "Ask Abhi Bhaiya AI" bubble sits over the footer links once you reach the end of
  // the page. It stays open everywhere else (closable by hand); at the bottom it closes itself.
  function initTeaserAutoClose() {
    // Rules: the bubble hides itself while the page is at the very bottom and comes back
    // when the student scrolls up again. If the student closes it (or opens the chat from
    // it), it stays closed — we never bring it back after a real tap.
    var t = document.getElementById("chat-teaser");
    if (!t) return;
    var userClosed = false;
    var x = document.getElementById("chat-teaser-close");
    if (x) x.addEventListener("click", function () { userClosed = true; });
    t.addEventListener("click", function () { userClosed = true; });
    function update() {
      var atBottom = window.innerHeight + window.scrollY >= document.documentElement.scrollHeight - 160;
      t.classList.toggle("v2-teaser-autohide", atBottom && !userClosed);
    }
    window.addEventListener("scroll", update, { passive: true });
    window.addEventListener("resize", update);
    update();
  }

  /* ---------------- 5. CHAT BUTTON TOOLTIPS ---------------- */
  // Native title tooltips stay stuck on screen while the cursor rests on the mic during
  // recording. Our own tooltip shows on hover only, and hides on click until the
  // pointer leaves the button.
  function initTips() {
    document.querySelectorAll("[data-v2tip]").forEach(function (b) {
      b.addEventListener("pointerdown", function () { b.classList.add("v2-tip-off"); });
      b.addEventListener("pointerleave", function () { b.classList.remove("v2-tip-off"); });
    });
  }

  function start() { initNav(); loadCMS(); initTeaserAutoClose(); initTips(); }
  if (document.readyState === "loading") document.addEventListener("DOMContentLoaded", start);
  else start();
})();
