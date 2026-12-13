# Padhle India v2 — setup steps (one time)

Website changes go live when the `redesign-v2` pull request is merged on GitHub (Vercel deploys automatically).
Three things live outside GitHub and must be done by hand, once.

## 1. Firestore security rules (Firebase) — do this FIRST, before merging
1. https://console.firebase.google.com → project **padhle-india** → Firestore Database → **Rules**
2. Delete everything there, paste the whole file `firestore.rules` from this repo, click **Publish**.

Why: the old rule let any signed-in student read and delete every lead.
The admin panel (/admin) only works with these new rules.

## 2. Cloudflare worker (chatbot) — v10
1. https://dash.cloudflare.com → Workers & Pages → **padhleindia** → Edit code
2. Select all of `worker.js`, paste the whole file `cloudflare/worker.js`, **Deploy**.
3. Settings → **Bindings** → Add → **Workers AI** → variable name `AI` → Save.
   (Free last-resort fallback. No key needed.)
4. Optional extra fallback: create a free key at https://aistudio.google.com/apikey and add it under
   Settings → Variables and Secrets → **Secret** named `GEMINI_API_KEY`. Never paste keys into GitHub or chat.
5. If you open the site from another domain later, add it (comma separated) as a plain variable
   `EXTRA_ALLOWED_ORIGINS`, e.g. `padhle.in`.

## 3. Google Search Console
1. https://search.google.com/search-console → Add property → `https://www.padhleindia.com`
2. Verify (DNS or HTML tag), then Sitemaps → submit `sitemap.xml`.
3. URL inspection → `https://www.padhleindia.com/abhi-bhaiya` → Request indexing.

## Admin panel
- Open https://www.padhleindia.com/admin and sign in with raiabhinaykumar@gmail.com
- Team access tab: add teammates as Viewer (leads only) or Editor (leads + site content).
- Site content tab: edit any batch / YouTube / channel / resource card → **Save & publish**.

## Where things are
| File | What |
|---|---|
| `index.html` | the website (all original sections kept) |
| `v2-theme.css` | the new look (glass nav, headings, borders, QR cards, mobile fixes) |
| `v2.js` | nav highlight, lead-source tracking, applies admin edits |
| `admin.html` | admin panel |
| `abhi-bhaiya.html` | SEO profile page (/abhi-bhaiya) |
| `firestore.rules` | paste into Firebase (step 1) |
| `cloudflare/worker.js` | paste into Cloudflare (step 2) |
