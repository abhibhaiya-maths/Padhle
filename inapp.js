/* Google blocks "Sign in with Google" inside in-app browsers (Instagram, Facebook,
   Telegram, LinkedIn, Snapchat, Android WebViews): the student just sees
   "403 disallowed_useragent" and the lead is lost. This file spots those browsers
   and, when the student taps a Google sign-in button, offers to open the same page
   in Chrome or Safari, where sign-in works. Shared by index.html and studymaterial.html. */
(function () {
  var ua = navigator.userAgent || "";
  var isAndroid = /Android/i.test(ua);
  var isIOS = /iPhone|iPad|iPod/i.test(ua) || (navigator.platform === "MacIntel" && navigator.maxTouchPoints > 1);
  var inApp =
    /FBAN|FBAV|FB_IAB|Instagram|Telegram|LinkedInApp|Snapchat|Line\/|MicroMessenger|Twitter|Pinterest|musical_ly|BytedanceWebview/i.test(ua) ||
    (isAndroid && /; wv\)/.test(ua)) ||
    (isIOS && !/Safari\//.test(ua) && !/CriOS|FxiOS|EdgiOS/.test(ua));
  window.__piInApp = inApp;
  if (!inApp) return;

  var css =
    "#pi-inapp{position:fixed;inset:0;z-index:2147483000;display:flex;align-items:flex-end;justify-content:center;background:rgba(2,8,6,.72);-webkit-backdrop-filter:blur(8px);backdrop-filter:blur(8px);font-family:Inter,system-ui,sans-serif}" +
    "#pi-inapp .card{width:min(440px,100%);margin:12px;padding:22px 20px 18px;border-radius:22px;background:#0f1f19;border:1px solid rgba(242,169,59,.45);box-shadow:0 30px 80px -20px #000;color:#E8EEE9}" +
    "#pi-inapp h3{margin:0 0 6px;font-size:19px;color:#F2A93B}" +
    "#pi-inapp p{margin:0 0 16px;font-size:14px;line-height:1.55;color:#B8C4BD}" +
    "#pi-inapp ol{margin:0 0 16px;padding-left:20px;font-size:14px;line-height:1.7;color:#E8EEE9}" +
    "#pi-inapp a,#pi-inapp button{display:flex;align-items:center;justify-content:center;width:100%;min-height:48px;border-radius:14px;font-weight:700;font-size:15px;text-decoration:none;border:0;cursor:pointer;margin-top:8px}" +
    "#pi-inapp .go{background:#F2A93B;color:#111}" +
    "#pi-inapp .copy{background:rgba(255,255,255,.08);color:#fff;border:1px solid rgba(255,255,255,.15)}" +
    "#pi-inapp .skip{background:none;color:#8FA39A;font-weight:600;font-size:13px;min-height:36px}";

  function show(onSkip) {
    if (document.getElementById("pi-inapp")) return;
    var st = document.createElement("style"); st.textContent = css; document.head.appendChild(st);
    var url = location.href;
    var box = document.createElement("div"); box.id = "pi-inapp";
    var steps = isAndroid
      ? "<p>Google sign-in does not work inside this app's browser. Tap below to open this page in Chrome — it takes one second.</p>" +
        '<a class="go" href="intent://' + location.host + location.pathname + location.search + "#Intent;scheme=https;package=com.android.chrome;S.browser_fallback_url=" + encodeURIComponent(url) + ';end">Open in Chrome</a>'
      : "<p>Google sign-in does not work inside this app's browser. Open this page in Safari:</p>" +
        "<ol><li>Tap the <b>⋯</b> or <b>share</b> button (top or bottom corner)</li><li>Choose <b>Open in Safari</b> / <b>Open in browser</b></li></ol>";
    box.innerHTML =
      '<div class="card" role="dialog" aria-modal="true" aria-labelledby="pi-inapp-t"><h3 id="pi-inapp-t">Open in your browser to sign in</h3>' +
      steps +
      '<button class="copy" type="button">Copy page link</button>' +
      '<button class="skip" type="button">Try here anyway</button></div>';
    document.body.appendChild(box);
    box.querySelector(".copy").onclick = function () {
      var b = this;
      var done = function () { b.textContent = "Link copied — paste it in Chrome / Safari"; };
      if (navigator.clipboard && navigator.clipboard.writeText) navigator.clipboard.writeText(url).then(done, function () { prompt("Copy this link:", url); });
      else prompt("Copy this link:", url);
    };
    box.querySelector(".skip").onclick = function () { box.remove(); onSkip && onSkip(); };
    box.addEventListener("click", function (e) { if (e.target === box) box.remove(); });
  }
  window.__piInAppPrompt = show;

  var skipped = false;
  document.addEventListener("click", function (e) {
    if (skipped) return;
    var btn = e.target.closest && e.target.closest("#btn-google, #google-signin-btn");
    if (!btn) return;
    // main site: let its own T&C check run first
    var tc = document.getElementById("login-tc-agree");
    if (btn.id === "google-signin-btn" && tc && !tc.checked) return;
    e.preventDefault(); e.stopImmediatePropagation();
    show(function () { skipped = true; btn.click(); });
  }, true);
})();
