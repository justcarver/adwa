// The server prefixes its static-asset content hash so every deployed shell
// update gets a new worker and an atomic cache, even after UI-only changes.
const CACHE=`adwa-shell-${self.ADWA_BUILD_ID || '2026-11-23-v1'}`;
const ASSETS=[
  '/', '/index.html', '/app.js', '/styles.css', '/imports.js', '/imports.css',
  '/interval-model.js', '/interval-audio.js', '/interval-timer.js', '/interval-timer.css',
  '/training.js', '/training.css', '/record-metrics.js', '/offline.js', '/offline-store.js', '/pwa.js',
  '/manifest.webmanifest', '/icon.svg', '/icons/icon-192.png', '/icons/icon-512.png',
  '/icons/maskable-512.png', '/icons/apple-touch-icon.png',
];
const staticPaths=new Set(ASSETS);

self.addEventListener('install',event=>{
  // No skipWaiting: a new worker must not replace a version used by an active
  // form. Cache.addAll is atomic, so an incomplete shell never becomes active.
  event.waitUntil(caches.open(CACHE).then(cache=>cache.addAll(ASSETS)));
});
self.addEventListener('activate',event=>{
  event.waitUntil((async()=>{
    const keys=await caches.keys();
    await Promise.all(keys.filter(key=>key.startsWith('adwa-shell-')&&key!==CACHE).map(key=>caches.delete(key)));
    // First install may claim the initially uncontrolled page. Updates reach
    // this phase only when old clients close, or after explicit confirmation.
    await self.clients.claim();
  })());
});
self.addEventListener('message',event=>{
  if(event.data?.type==='ACTIVATE_UPDATE')self.skipWaiting();
});
self.addEventListener('fetch',event=>{
  const request=event.request;
  const url=new URL(request.url);
  if(request.method!=='GET' || url.origin!==self.location.origin || url.pathname.startsWith('/api/'))return;
  if(request.mode==='navigate') {
    event.respondWith((async()=>{
      const cache=await caches.open(CACHE);
      const shell=await cache.match('/');
      return shell || fetch(request);
    })());
  } else if(staticPaths.has(url.pathname)) {
    event.respondWith((async()=>{
      const cache=await caches.open(CACHE);
      return await cache.match(url.pathname) || fetch(request);
    })());
  }
});
