// Never serve cached power readings. Only handle navigation failures in this app.
self.addEventListener('fetch', event => {
  const { request } = event;
  if (request.mode !== 'navigate' || !request.url.startsWith(self.registration.scope)) return;
  event.respondWith(fetch(request, { cache: 'no-cache' }).catch(() => new Response(
    '<!doctype html><html lang="uk"><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">' +
    '<title>Чавдар 13</title><body style="font:18px system-ui;color:#16374b;background:#f3f7fa;padding:8%">' +
    '<h1>Чавдар 13</h1><p>Не вдалося завантажити дані. Перевірте інтернет-з’єднання.</p>' +
    '<a href="./">Спробувати ще раз</a></body></html>',
    { status: 503, headers: { 'Content-Type': 'text/html; charset=utf-8', 'Cache-Control': 'no-store' } }
  )));
});
