const CACHE_PREFIX = 'naihuangbao-static-';
const CACHE_NAME = `${CACHE_PREFIX}v45`;

const publicTrial = new URL(self.location.origin).port === '8443';
const PRECACHE_URLS = [
  '/',
  '/style.css',
  '/main.js',
  '/voice.js',
  '/recorder.js',
  '/voice_player.js',
  '/hat_studio.js',
  '/family_features.js',
  '/complex_chat.js',
  '/room.svg',
  '/plush_rig.js',
  '/icon-192.png',
  '/icon-512.png',
  '/manifest.webmanifest',
];

const STATIC_WHITELIST = new Set(PRECACHE_URLS);

function isWhitelistedStaticRequest(request) {
  if (!request || request.method !== 'GET') {
    return false;
  }
  let url;
  try {
    url = new URL(request.url);
  } catch {
    return false;
  }
  if (url.origin !== self.location.origin) {
    return false;
  }
  if (url.search) {
    return false;
  }
  if (url.pathname === '/api' || url.pathname.startsWith('/api/')) {
    return false;
  }
  return STATIC_WHITELIST.has(url.pathname);
}

// Refresh fingerprints with python -B -m backend.refresh_trial_cache after asset edits.
const fingerprints = {
  "/style.css": "d1729d2ff7400c448f25a1bca2120e332620a4d38138c8377876181d5557f9cf",
  "/main.js": "583d71b9d9c1bfdee4fe63ff6230224e6ec81e79b8aa54c7406ebf4ca069b7ae",
  "/voice.js": "1fa208cd92fe6da8960d65bb6b196f625174e2d20ad4e4d947c72441bcf340ec",
  "/recorder.js": "05b2be6a7e9ef1e2714c0cef8d69f358a2de1bda6c16a1f5581639cc101b49f0",
  "/voice_player.js": "c714b13ebe560e158c512944708546b06442174e83ca1c11f3bdb0015f41625d",
  "/hat_studio.js": "3e068bdf5eafc1f9c87a66c51cb41c71351bb78c66220de0bcee05587a2f44f8",
  "/family_features.js": "9f26a3b5a4f391eedbd246cbb42c31d7ee2147999bd8c735e896c1525f1eae90",
  "/complex_chat.js": "ad54d4c819480af66489fc230043a4c838b5ce9fbf0101875d66a32e1efd0e63",
  "/room.svg": "65eb85fb06332fef8feb2e5e2d6f15969e4f8fa1c78d2757b0cc90688cd25544",
  "/plush_rig.js": "c9bbfbdeac5086354ced8ccc11ca5070e5ff21b866016d15ddcd2cfdd6d0597b",
  "/icon-192.png": "1f5ab16df846bf6f015d6579d08f69fea43885d6d600c51c1a9aab75fb83bf86",
  "/icon-512.png": "f9a2276867901c67d02dcb5a8ac284ee7ca6f753f21de3b1c43b8d2c881863f6",
  "/manifest.webmanifest": "04ece74ae1486f87046225dc874ac34c484c6adba5417b080a17144e204aa6fc"
};

async function reuseTrialAssets(cache) {
  const names = (await caches.keys()).filter(n => n.startsWith(CACHE_PREFIX) && n !== CACHE_NAME);
  const previous = await Promise.all(names.map(n => caches.open(n)));
  await Promise.all(Object.entries(fingerprints).map(async ([path, expected]) => {
    try {
      let response;
      for (const old of previous) {
        response = await old.match(path);
        if (response) break;
      }
      // Only read already downloaded resources. Never compete with the first visit.
      if (!response) response = await fetch(path, {cache:'only-if-cached', mode:'same-origin'});
      if (!response.ok || response.status !== 200) return;
      const digest = await crypto.subtle.digest('SHA-256', await response.clone().arrayBuffer());
      const actual = Array.from(new Uint8Array(digest), n => n.toString(16).padStart(2,'0')).join('');
      if (actual === expected) await cache.put(path, response);
    } catch { /* Cache misses are fetched on demand. */ }
  }));
}

self.addEventListener('install', (event) => {
  event.waitUntil(
    caches
      .open(CACHE_NAME)
      .then((cache) => publicTrial ? reuseTrialAssets(cache) : cache.addAll(PRECACHE_URLS))
      .then(() => self.skipWaiting()),
  );
});

self.addEventListener('activate', (event) => {
  event.waitUntil(
    caches
      .keys()
      .then((keys) =>
        Promise.all(
          keys
            .filter((key) => key.startsWith(CACHE_PREFIX) && key !== CACHE_NAME)
            .map((key) => caches.delete(key)),
        ),
      )
      .then(() => self.clients.claim()),
  );
});

self.addEventListener('fetch', (event) => {
  const { request } = event;
  if (!isWhitelistedStaticRequest(request)) {
    return;
  }

  const cacheKey = new URL(request.url).pathname;
  if (publicTrial) {
    event.respondWith((async () => {
      const cache = await caches.open(CACHE_NAME);
      const cached = await cache.match(cacheKey);
      if (cached && cacheKey !== '/') return cached;
      try {
        const response = await fetch(request);
        if (response.ok && response.type === 'basic') {
          await cache.put(cacheKey, response.clone()).catch(() => {});
        }
        return response;
      } catch (err) {
        if (cached) return cached;
        throw err;
      }
    })());
    return;
  }

  event.respondWith(
    fetch(request)
      .then((response) => {
        if (response && response.ok && (response.type === 'basic' || response.type === 'default')) {
          const copy = response.clone();
          caches.open(CACHE_NAME).then((cache) => cache.put(cacheKey, copy)).catch(() => {});
        }
        return response;
      })
      .catch(async () => {
        const cache = await caches.open(CACHE_NAME);
        const cached =
          typeof cache?.match === 'function'
            ? await cache.match(cacheKey)
            : await caches.match(cacheKey);
        if (cached) {
          return cached;
        }
        throw new Error(`Offline and not cached: ${cacheKey}`);
      }),
  );
});
