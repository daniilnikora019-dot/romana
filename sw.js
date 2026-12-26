importScripts('config.js');

/* Офлайн-кэш: оболочка и словарь - заранее, озвучку целиком
   докачивает страница в фоне (см. «озвучка на телефоне» в app.js). */
const SHELL = `${L.key}-shell-v8`;
const AUDIO = `${L.key}-audio-v2`;           // то же имя - в app.js
const SHELL_FILES = [
  './', './index.html', './style.css', './app.js', './config.js', './manifest.json',
  './icons/icon-192-v2.png', './icons/apple-touch-icon-v2.png',
  L.data.words, L.data.alphabet, L.data.audio, L.data.mnemonics,
  ...(L.grammar || []),                    // файлы тем грамматики; у некоторых языков их нет
];

self.addEventListener('install', (e) => {
  e.waitUntil(caches.open(SHELL).then(c => c.addAll(SHELL_FILES)).then(() => self.skipWaiting()));
});

self.addEventListener('activate', (e) => {
  e.waitUntil(caches.keys()
    .then(keys => Promise.all(keys.filter(k => k !== SHELL && k !== AUDIO).map(k => caches.delete(k))))
    .then(() => self.clients.claim()));
});

/* Safari просит звук кусками (заголовок Range) и ждёт ответа 206. В кэш же можно
   положить только файл целиком: cache.put ответа 206 отклоняется. Поэтому из сети
   всегда берём полный файл, а нужный кусок вырезаем сами. */
async function audioPart(res, range) {
  const m = /^bytes=(\d*)-(\d*)$/.exec(range || '');
  if (!m || (!m[1] && !m[2])) return res;
  const buf = await res.arrayBuffer(), size = buf.byteLength;
  const from = m[1] ? +m[1] : Math.max(0, size - +m[2]);
  const to = m[1] && m[2] ? Math.min(+m[2], size - 1) : size - 1;
  if (from > to) return new Response(null, { status: 416, headers: { 'Content-Range': `bytes */${size}` } });
  return new Response(buf.slice(from, to + 1), { status: 206, headers: {
    'Content-Type': res.headers.get('content-type') || 'audio/mpeg',
    'Content-Range': `bytes ${from}-${to}/${size}`,
    'Content-Length': String(to - from + 1), 'Accept-Ranges': 'bytes',
  } });
}

async function audioResponse(e) {
  const cache = await caches.open(AUDIO), url = e.request.url;
  let res = await cache.match(url, { ignoreVary: true });
  if (!res) {
    res = await fetch(url, { cache: 'no-cache' });        // не старый файл из кэша браузера
    if (res.status !== 200) return res;
    const copy = res.clone();
    e.waitUntil(cache.put(url, copy).catch(() => {}));   // нет места - просто играем из сети
  }
  return audioPart(res, e.request.headers.get('range'));
}

self.addEventListener('fetch', (e) => {
  const url = new URL(e.request.url);
  if (e.request.method !== 'GET' || url.origin !== location.origin) return;

  if (url.pathname.endsWith('.mp3')) {                       // озвучка: сначала кэш, потом сеть
    if (e.request.headers.has('x-save')) return;             // скачивание впрок: в кэш кладёт сама страница
    e.respondWith(audioResponse(e));
    return;
  }

  /* Словарь и прочие данные: сначала из памяти устройства, потом проверка сети.
     Раньше они качались заново при каждом запуске — почти два мегабайта, и всё
     это время на экране висело «загружаю словарь». Данные меняются редко, так
     что отдаём сохранённое сразу, а свежее подтягиваем в фоне; если оно
     отличается, сообщаем странице, и та обновляет словарь без перезапуска. */
  if (url.pathname.includes('/data/') && url.pathname.endsWith('.json')) {
    e.respondWith(caches.open(SHELL).then(async (cache) => {
      const saved = await cache.match(e.request);
      const fresh = fetch(new Request(e.request.url, { cache: 'no-store', credentials: 'same-origin' }))
        .then(async (res) => {
          if (!res.ok) return null;
          const mark = (r) => r.headers.get('etag') || r.headers.get('content-length') || '';
          const changed = saved && mark(saved) !== mark(res);
          await cache.put(e.request, res.clone());
          if (changed) {
            const clients = await self.clients.matchAll({ type: 'window' });
            for (const c of clients) c.postMessage({ type: 'data-updated', path: url.pathname });
          }
          return res;
        })
        .catch(() => null);
      return saved || (await fresh) || fetch(e.request);
    }));
    return;
  }

  // оболочка: свежее из сети в обход промежуточных кэшей, при отсутствии связи — из кэша
  e.respondWith(
    fetch(new Request(e.request.url, { cache: 'no-store', credentials: 'same-origin' }))
      .then((res) => {
        if (res.ok) { const copy = res.clone(); caches.open(SHELL).then(c => c.put(e.request, copy)); }
        return res;
      })
      .catch(() => caches.match(e.request).then(r => r || caches.match('./index.html')))
  );
});

/* Напоминание с сервера (см. «напоминания» в app.js). Тег один на приложение:
   новое напоминание заменяет непрочитанное, а не копится стопкой. */
self.addEventListener('push', (e) => {
  let d = {};
  try { d = e.data ? e.data.json() : {}; } catch (err) { d = { body: e.data && e.data.text() }; }
  e.waitUntil(self.registration.showNotification(d.title || L.name, {
    body: d.body || '', tag: d.tag || `${L.key}-reminder`,
    icon: './icons/icon-192-v2.png', badge: './icons/icon-192-v2.png',
    data: { url: d.url || './' },
  }));
});

self.addEventListener('notificationclick', (e) => {
  e.notification.close();
  const url = new URL((e.notification.data && e.notification.data.url) || './', self.registration.scope).href;
  e.waitUntil(self.clients.matchAll({ type: 'window', includeUncontrolled: true }).then((list) => {
    for (const c of list) if ('focus' in c) return c.focus();
    return self.clients.openWindow(url);
  }));
});
