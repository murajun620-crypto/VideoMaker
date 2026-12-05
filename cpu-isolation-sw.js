const encoderFrame = new URL('./encoder-frame.html', self.location.href);

self.addEventListener('install', (event) => event.waitUntil(self.skipWaiting()));

self.addEventListener('fetch', (event) => {
  const { request } = event;
  if (request.method !== 'GET' || request.mode !== 'navigate' || request.destination !== 'iframe'
    || request.url !== encoderFrame.href) return;
  event.respondWith(fetch(request).then((response) => {
    if (!response.ok || response.type !== 'basic') return response;
    const headers = new Headers(response.headers);
    headers.set('Document-Isolation-Policy', 'isolate-and-credentialless');
    return new Response(response.body, { status: response.status, statusText: response.statusText, headers });
  }));
});
