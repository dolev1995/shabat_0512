/* Service Worker: הכנות לשבת
   מפורסם ב-GitHub Pages תחת /shabat_0512/ ; כל הנתיבים יחסיים ל-scope.
   cache ייחודי לאפליקציה: הקידומת "shabat0512-" . הניקוי מוחק רק caches עם הקידומת הזו,
   כדי לא לפגוע באפליקציות אחרות באותו origin (dolev1995.github.io). */
const PREFIX = 'shabat0512-';
const CACHE = PREFIX + 'v1';           // להעלות מספר גרסה רק כשמשנים קבצי נכסים (אייקונים, manifest)
const SCOPE_URL = new URL(self.registration.scope);
const INDEX = new URL('./index.html', SCOPE_URL).href;
const CORE = ['./', './index.html', './manifest.json'];
const OPTIONAL = [
  './icons/icon-192.png', './icons/icon-512.png', './icons/icon-512-maskable.png',
  './icons/apple-touch-icon.png', './icons/favicon-32.png'
];
const FONT_HOSTS = ['fonts.googleapis.com', 'fonts.gstatic.com'];

self.addEventListener('install', (event) => {
  event.waitUntil((async () => {
    const cache = await caches.open(CACHE);
    // קבצי הליבה חובה: אם אחד חסר, ההתקנה נכשלת בכוונה ולא נשמרת גרסה חלקית
    await cache.addAll(CORE.map((u) => new Request(u, { cache: 'reload' })));
    // אייקונים: ניסיון שאינו חוסם
    await Promise.allSettled(OPTIONAL.map((u) => cache.add(new Request(u, { cache: 'reload' }))));
    await self.skipWaiting();
  })());
});

self.addEventListener('activate', (event) => {
  event.waitUntil((async () => {
    const keys = await caches.keys();
    await Promise.all(keys.filter((k) => k.startsWith(PREFIX) && k !== CACHE).map((k) => caches.delete(k)));
    await self.clients.claim();
  })());
});

self.addEventListener('fetch', (event) => {
  const req = event.request;
  if (req.method !== 'GET') return;
  const url = new URL(req.url);

  if (url.origin === location.origin && url.pathname.startsWith(SCOPE_URL.pathname)) {
    if (req.mode === 'navigate') { event.respondWith(handleNavigation(req)); return; }
    event.respondWith(staleWhileRevalidate(req));
    return;
  }
  if (FONT_HOSTS.includes(url.hostname)) { event.respondWith(staleWhileRevalidate(req)); }
});

// דף ראשי: קודם הרשת (כדי לקבל עדכונים), ואם אין רשת או שהיא איטית מעל 4 שניות, העותק השמור
async function handleNavigation(req) {
  const cache = await caches.open(CACHE);
  const network = fetch(req).then((res) => {
    if (res && res.ok) cache.put(INDEX, res.clone());
    return res;
  });
  try {
    return await Promise.race([
      network,
      new Promise((_, reject) => setTimeout(() => reject(new Error('timeout')), 4000))
    ]);
  } catch (err) {
    const cached = await cache.match(INDEX);
    if (cached) { network.catch(() => {}); return cached; }
    return network;
  }
}

// נכסים סטטיים ופונטים: מחזיר מהמטמון מיד ומרענן ברקע
async function staleWhileRevalidate(req) {
  const cache = await caches.open(CACHE);
  const cached = await cache.match(req);
  const network = fetch(req).then((res) => {
    if (res && (res.ok || res.type === 'opaque')) cache.put(req, res.clone());
    return res;
  }).catch(() => null);
  return cached || (await network) || Response.error();
}
