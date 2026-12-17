/* =====================================================================
   genesis/hilos-sw.js · Activa el modo multihilo en GitHub Pages
   ---------------------------------------------------------------------
   GitHub Pages no deja poner las cabeceras COOP/COEP, que el navegador
   exige para usar varios núcleos en WebAssembly. Este service worker
   las añade a las respuestas de nuestra propia web. Solo controla la
   carpeta /genesis/, así que no toca a Vértice ni a su sw.js.
   ===================================================================== */
self.addEventListener("install", () => self.skipWaiting());
self.addEventListener("activate", e => e.waitUntil(self.clients.claim()));
self.addEventListener("fetch", e => {
  const r = e.request;
  if (new URL(r.url).origin !== self.location.origin) return;   // lo externo, tal cual
  if (r.cache === "only-if-cached" && r.mode !== "same-origin") return;
  e.respondWith(fetch(r).then(res => {
    if (!res || res.status === 0) return res;
    const h = new Headers(res.headers);
    h.set("Cross-Origin-Embedder-Policy", "require-corp");
    h.set("Cross-Origin-Opener-Policy", "same-origin");
    h.set("Cross-Origin-Resource-Policy", "same-origin");
    return new Response(res.body, { status: res.status, statusText: res.statusText, headers: h });
  }));
});
