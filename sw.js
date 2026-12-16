const C="vertice-v4";
const FILES=["./","index.html","manifest.webmanifest","apple-touch-icon.png","icon-192.png","icon-512.png","cerebro.js","atajos.js"];
self.addEventListener("install",e=>{e.waitUntil(caches.open(C).then(c=>c.addAll(FILES)).then(()=>self.skipWaiting()))});
self.addEventListener("activate",e=>{e.waitUntil(caches.keys().then(k=>Promise.all(k.filter(x=>x!==C&&x!=="vertice-voz").map(x=>caches.delete(x)))).then(()=>self.clients.claim()))});
self.addEventListener("fetch",e=>{
  if(e.request.method!=="GET")return;
  const u=new URL(e.request.url);
  if(u.origin!==location.origin)return;
  const net=new Promise((res,rej)=>{
    const t=setTimeout(()=>rej("lento"),4000);
    fetch(u.href,{cache:"no-cache"}).then(r=>{clearTimeout(t);res(r)},err=>{clearTimeout(t);rej(err)});
  });
  e.respondWith(net.then(r=>{
    if(r.ok){const cp=r.clone();caches.open(C).then(c=>c.put(u.pathname,cp))}
    return r;
  }).catch(()=>caches.match(u.pathname).then(m=>m||(e.request.mode==="navigate"?caches.match("index.html"):Response.error()))));
});
