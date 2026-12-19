/* =====================================================================
   cerebro.js · El cerebro de Vertice (rotador de IAs gratuitas)
   ---------------------------------------------------------------------
   Qué hace:
   - Pregunta a la primera IA de la lista que tenga clave y esté libre.
   - Si esa IA dice "agotada" (429), "sin saldo" (402), falla (5xx),
     o tarda demasiado, salta a la siguiente sin que lo notes.
   - Recuerda cuál se agotó y hasta cuándo, aunque cierres Vertice,
     y vuelve a usarla cuando se cumple el plazo.
   - Mantiene una conversación corta (últimos 6 intercambios) para que
     sea rápida y barata, y la olvida tras 5 minutos de silencio.
   - Devuelve solo texto limpio para leerlo en voz alta.

   AVISO IMPORTANTE SOBRE LAS CLAVES:
   Vertice está en GitHub Pages, que es público. Una clave escrita en
   este archivo o en index.html la puede copiar CUALQUIERA (y GitHub
   puede bloquearla o revocarla al verla). Por eso este módulo NO lleva
   claves en el código: se guardan solo en tu iPad (localStorage) desde
   Ajustes. Así no salen en el repositorio.
   Las claves se ponen en Vertice > Ajustes. Con la de Gemini rotan tres
   modelos de Google (cada uno con su propio límite) y además funciona la
   voz humana (módulo Voz, más abajo). OpenRouter es opcional.

   Uso desde index.html:
     const texto = await Cerebro.preguntar("lo que dijo Bruno");
     // texto es la respuesta, o null si ninguna IA pudo contestar
   ===================================================================== */
(function () {
  "use strict";

  /* ---------- 1. Lista de IAs (en orden de preferencia) ----------
     id      : nombre corto, sin espacios (se usa para guardar la clave)
     nombre  : cómo se llama en los avisos
     url     : dirección "chat/completions" (formato OpenAI). Vacía = se salta
     modelo  : nombre exacto del modelo en ese proveedor
     sinClave: true para tu Worker, que ya pone las claves él
     armar / leer: opcionales, solo si un proveedor usa otro formato

     claveId : usa la clave guardada con ese nombre (varios modelos, una clave)
     extra   : campos que se añaden a la petición

     Van primero los modelos rápidos: en una conversación hablada se nota
     más un segundo de espera que un punto extra de listeza. */
  const GOOGLE = "https://generativelanguage.googleapis.com/v1beta/openai/chat/completions";
  const IAS = [
    { id: "worker", nombre: "Mi Worker", sinClave: true, url: "", modelo: "auto", ms: 15000 }, // opcional
    { id: "gemini", nombre: "Gemini Lite", url: GOOGLE, modelo: "gemini-3.5-flash-lite", extra: { reasoning_effort: "low" } },
    { id: "gemini-31", claveId: "gemini", nombre: "Gemini Lite 3.1", url: GOOGLE, modelo: "gemini-3.1-flash-lite", extra: { reasoning_effort: "low" } },
    { id: "gemini-flash", claveId: "gemini", nombre: "Gemini Flash", url: GOOGLE, modelo: "gemini-3.8-flash", extra: { reasoning_effort: "low" } },
    { id: "openrouter", nombre: "OpenRouter", url: "https://openrouter.ai/api/v1/chat/completions", modelo: "openrouter/free", ms: 12000 },
  ];

  /* ---------- 2. Ajustes ---------- */
  const AJ = {
    tiempoPorIA: 9000,        // ms máximos esperando a una IA antes de saltar
    tiempoTotal: 24000,       // ms máximos en total para una pregunta
    maxTokens: 900,           // margen: los modelos que razonan gastan parte aquí
    intercambios: 6,          // cuántos ida-y-vuelta recuerda
    olvidarTras: 5 * 60000,   // ms de silencio tras los que empieza de cero
    maxLetras: 450,           // recorta respuestas largas para la voz
    personalidad:
      "Eres Vertice, un asistente de voz en español que vive en un iPad. " +
      "Hablas con Bruno como una persona: natural, cercano y con algo de humor seco. " +
      "Responde en 1 a 3 frases cortas, sin listas, sin markdown, sin emojis y sin enlaces, " +
      "porque todo se lee en voz alta. Si no sabes algo, dilo. " +
      "No tienes internet ni datos en vivo: si te preguntan por noticias, resultados o precios, avisa de que podría estar anticuado. " +
      "Nunca digas que has hecho algo en el iPad (abrir, enviar, guardar o programar): de eso se encarga otra parte de Vertice.",
  };

  /* ---------- 3. Memoria local (solo en este iPad) ---------- */
  const K_CLAVE = "vertice.clave.";
  const K_ESTADO = "vertice.cerebro.estado";
  const ls = (() => { try { return window.localStorage; } catch (e) { return null; } })();
  const leerJSON = (k, d) => { try { return JSON.parse(ls.getItem(k)) || d; } catch (e) { return d; } };
  const escribir = (k, v) => { try { ls.setItem(k, typeof v === "string" ? v : JSON.stringify(v)); } catch (e) {} };

  let estado = leerJSON(K_ESTADO, {});   // { id: { hasta, motivo, fallos } }
  const guardarEstado = () => escribir(K_ESTADO, estado);
  const claveGuardada = id => { try { return (ls && ls.getItem(K_CLAVE + id)) || ""; } catch (e) { return ""; } };
  const claveDe = p => p.clave || claveGuardada(p.claveId || p.id);
  const lista = () => IAS.filter(p => p.url && (p.sinClave || claveDe(p)));

  // Cosas que le pides que recuerde ("recuerda que mi hermana se llama Ana")
  const K_DATOS = "vertice.recuerdos";
  let datos = leerJSON(K_DATOS, []);
  if (!Array.isArray(datos)) datos = [];
  const recuerdos = {
    todos: () => datos.slice(),
    guardar: t => { t = String(t).trim().slice(0, 200); if (!t) return; datos = datos.filter(d => d !== t).concat(t).slice(-40); escribir(K_DATOS, datos); },
    borrar: () => { datos = []; escribir(K_DATOS, datos); },
  };

  /* ---------- 4. Cuánto descansar según el error ---------- */
  const MIN = 60000, HORA = 60 * MIN;
  function castigo(p, motivo, retryAfterSeg) {
    const e = estado[p.id] || { fallos: 0 };
    e.fallos = (e.fallos || 0) + 1;
    const n = Math.min(e.fallos - 1, 6);
    let espera;
    if (motivo === "agotada") espera = retryAfterSeg ? retryAfterSeg * 1000 : Math.min(MIN * 2 ** n, 6 * HORA);
    else if (motivo === "sin cuota hoy") espera = 3 * HORA;
    else if (motivo === "sin saldo") espera = 12 * HORA;
    else if (motivo === "clave rechazada") espera = 24 * HORA;
    else if (motivo === "revisa URL o modelo") espera = HORA;
    else espera = Math.min(30000 * 2 ** n, 10 * MIN); // caída, lenta o bloqueada
    e.hasta = Date.now() + espera;
    e.motivo = motivo;
    estado[p.id] = e;
    guardarEstado();
  }
  const libre = p => !estado[p.id] || Date.now() >= (estado[p.id].hasta || 0);
  // Fallos pasajeros (red, lentitud): si no queda nadie más, se reintenta igual
  const pasajero = p => /^(muy lenta|sin conexión|caída|respuesta vacía)/.test((estado[p.id] || {}).motivo || "");

  /* ---------- 5. Conversación corta ---------- */
  let hist = [], ultima = 0;
  function mensajes(pregunta) {
    if (Date.now() - ultima > AJ.olvidarTras) hist = [];
    const hoy = new Date().toLocaleString("es-ES", { weekday: "long", day: "numeric", month: "long", hour: "numeric", minute: "2-digit" });
    const sabe = datos.length ? " Lo que Bruno te ha pedido recordar: " + datos.join("; ") + "." : "";
    return [{ role: "system", content: AJ.personalidad + sabe + " Ahora es " + hoy + "." }]
      .concat(hist, [{ role: "user", content: pregunta }]);
  }

  /* ---------- 6. Limpiar la respuesta para la voz ---------- */
  function limpiar(t, largo) {
    t = String(t || "").replace(/<think>[\s\S]*?(<\/think>|$)/gi, "");  // razonamiento interno
    if (largo) return t.replace(/```\w*/g, "").replace(/\*\*|^#+\s*/gm, "").trim().slice(0, 3000); // textos para pegar en otra app
    const i = t.indexOf("{"), j = t.lastIndexOf("}");
    if (i >= 0 && j > i && /"accion"/.test(t)) return t.slice(i, j + 1);   // una orden: no se toca
    t = t
      .replace(/https?:\/\/\S+/g, "")
      .replace(/[*_#`>|~]+/g, "")
      .replace(/^\s*[-•]\s+/gm, "")
      .replace(/\s+/g, " ")
      .trim();
    if (t.length > AJ.maxLetras) {
      const corte = t.slice(0, AJ.maxLetras);
      const fin = Math.max(corte.lastIndexOf(". "), corte.lastIndexOf("? "), corte.lastIndexOf("! "));
      t = fin > 80 ? corte.slice(0, fin + 1) : corte + "…";
    }
    return t;
  }

  /* ---------- 7. Llamar a una IA ---------- */
  function armarOpenAI(msgs, p) {
    return { model: p.modelo, messages: msgs, max_tokens: AJ.maxTokens, temperature: 0.7, stream: false, ...(p.extra || {}) };
  }
  function leerOpenAI(j) {
    return j && j.choices && j.choices[0] && j.choices[0].message && j.choices[0].message.content;
  }

  async function probar(p, msgs, msMax, señalExterna, largo) {
    const ctl = new AbortController();
    const reloj = setTimeout(() => ctl.abort(), msMax);
    const cortar = () => ctl.abort();
    if (señalExterna) señalExterna.addEventListener("abort", cortar);
    const cab = { "Content-Type": "application/json" };
    const clave = claveDe(p);
    if (clave) cab.Authorization = "Bearer " + clave;
    try {
      const r = await fetch(p.url, {
        method: "POST", headers: cab, signal: ctl.signal,
        body: JSON.stringify((p.armar || armarOpenAI)(msgs, p)),
      });
      if (!r.ok) {
        const cuerpo = await r.text().catch(() => "");
        const ra = parseInt(r.headers.get("retry-after"), 10) || Math.ceil(parseFloat((/"retryDelay":\s*"([\d.]+)s/.exec(cuerpo) || [])[1]));
        const motivo =
          r.status === 429 ? (/PerDay|per-day/i.test(cuerpo) ? "sin cuota hoy" : "agotada") :
          r.status === 402 ? "sin saldo" :
          (r.status === 401 || r.status === 403 || /API.?key not valid|API_KEY_INVALID/i.test(cuerpo)) ? "clave rechazada" :
          (r.status === 400 || r.status === 404 || r.status === 422) ? "revisa URL o modelo" :
          "caída (" + r.status + ")";
        return { ok: false, motivo, ra: isFinite(ra) ? ra : 0 };
      }
      const j = await r.json();
      const texto = limpiar((p.leer || leerOpenAI)(j), largo);
      return texto ? { ok: true, texto, quien: j && j.proveedor } : { ok: false, motivo: "respuesta vacía" };
    } catch (e) {
      if (señalExterna && señalExterna.aborted) return { ok: false, cancelada: true };
      // AbortError = tardó demasiado. TypeError = sin red o bloqueo CORS.
      return { ok: false, motivo: e.name === "AbortError" ? "muy lenta" : "sin conexión o bloqueada" };
    } finally {
      clearTimeout(reloj);
      if (señalExterna) señalExterna.removeEventListener("abort", cortar);
    }
  }

  /* ---------- 8. Preguntar (el rotador) ---------- */
  let enCurso = null;
  // op.largo = texto para otra app: sin recortar y sin mezclarlo con la charla
  async function preguntar(pregunta, op) {
    op = op || {};
    if (enCurso) enCurso.abort();               // si hablas encima, manda la última
    const yo = new AbortController();
    enCurso = yo;
    const inicio = Date.now();
    const msgs = op.largo
      ? [{ role: "system", content: op.sistema || "Escribe en español." }, { role: "user", content: pregunta }]
      : mensajes(pregunta);
    const todas = lista();
    let candidatas = todas.filter(libre);
    if (!candidatas.length) candidatas = todas.filter(pasajero);

    if (!candidatas.length) {
      avisar(todas.length ? "IA: todas descansando, " + proximaLibre() : "IA: no hay ninguna clave guardada");
      enCurso = null;
      return null;
    }
    for (const p of candidatas) {
      const queda = AJ.tiempoTotal - (Date.now() - inicio);
      if (queda < 1500 || yo.signal.aborted) break;
      const t0 = Date.now();
      const r = await probar(p, msgs, Math.min(p.ms || AJ.tiempoPorIA, queda), yo.signal, op.largo);
      if (r.cancelada || yo.signal.aborted) return null;
      if (r.ok) {
        if (estado[p.id]) { delete estado[p.id]; guardarEstado(); }
        if (!op.largo) {
          hist.push({ role: "user", content: pregunta }, { role: "assistant", content: r.texto });
          hist = hist.slice(-AJ.intercambios * 2);
          ultima = Date.now();
        }
        avisar((r.quien ? p.nombre + " → " + r.quien : p.nombre) + " · " + ((Date.now() - t0) / 1000).toFixed(1) + " s");
        if (enCurso === yo) enCurso = null;
        return r.texto;
      }
      if (navigator.onLine === false) { avisar("Sin internet"); break; }  // la culpa no es de la IA
      castigo(p, r.motivo, r.ra);
      avisar("IA: " + p.nombre + " " + r.motivo);
    }
    if (enCurso === yo) enCurso = null;
    return null;
  }
  const cancelar = () => { if (enCurso) { enCurso.abort(); enCurso = null; } };

  // Prueba una clave recién puesta. Devuelve "" si va bien, o el motivo.
  async function probarClave(id) {
    const p = IAS.find(x => x.id === id);
    if (!p || !claveDe(p)) return "sin clave";
    const r = await probar(p, [{ role: "user", content: "Responde solo: hola" }], 12000);
    return r.ok ? "" : r.motivo;
  }

  function proximaLibre() {
    const t = Math.min.apply(null, lista().map(p => (estado[p.id] && estado[p.id].hasta) || Infinity));
    if (!isFinite(t)) return "prueba en un rato";
    return "la primera vuelve a las " + new Date(t).toLocaleTimeString("es-ES", { hour: "numeric", minute: "2-digit" });
  }

  /* ---------- 9. Claves y utilidades ---------- */
  function guardarClave(id, clave) {
    if (!ls) return false;
    clave = String(clave || "").trim();
    try { if (clave) ls.setItem(K_CLAVE + id, clave); else ls.removeItem(K_CLAVE + id); } catch (e) { return false; }
    for (const p of IAS) if ((p.claveId || p.id) === id) delete estado[p.id];  // clave nueva = vuelve a probarla ya
    guardarEstado();
    return true;
  }
  let avisar = () => {};
  window.Cerebro = {
    IAS, AJ, preguntar, cancelar, guardarClave, probarClave, recuerdos,
    tieneClave: id => !!claveGuardada(id), claveGuardada, listas: () => lista().length,
    olvidar: () => { hist = []; },
    reiniciarEstado: () => { estado = {}; guardarEstado(); },
    estado: () => JSON.parse(JSON.stringify(estado)),
    alAvisar: fn => { avisar = typeof fn === "function" ? fn : () => {}; },
  };
})();

/* =====================================================================
   Voz · cómo suena Vertice
   ---------------------------------------------------------------------
   1. Voz humana: la genera Gemini con tu misma clave.
   2. Si no hay clave, se acabó la cuota o tarda, habla la voz del iPad.
   Safari solo deja usar a las webs las voces básicas del iPad, aunque te
   descargues las buenas: por eso la humana tiene que venir de fuera.
   ===================================================================== */
(function () {
  "use strict";
  const API = "https://generativelanguage.googleapis.com/v1beta/models/";
  const MODELOS = ["gemini-3.8-flash-lite-tts", "gemini-3.8-flash-tts", "gemini-3.1-flash-tts-preview"];
  const VOCES = ["Algieba", "Charon", "Puck", "Orus", "Kore", "Aoede", "Leda", "Sulafat"];
  const ACENTO = { "es-ES": "Castilian Spanish (Spain)", "es-MX": "Mexican Spanish", "es-US": "neutral Latin American Spanish" };
  const op = { humana: true, voz: "Algieba", sistema: "", acento: "es-ES", velocidad: 1.05 };
  const K = "vertice.voz.descanso", CACHE = "vertice-voz";
  let descanso = {};
  try { descanso = JSON.parse(localStorage.getItem(K)) || {}; } catch (e) {}
  const descansar = (m, ms) => { descanso[m] = Date.now() + ms; try { localStorage.setItem(K, JSON.stringify(descanso)); } catch (e) {} };

  /* ---------- Audio: un solo <audio>, desbloqueado con el primer toque ---------- */
  const au = new Audio(); au.preload = "auto";
  function wav(pcm, hz) {
    const b = new Uint8Array(44 + pcm.length), d = new DataView(b.buffer), t = (o, s) => { for (let i = 0; i < 4; i++) b[o + i] = s.charCodeAt(i); };
    t(0, "RIFF"); d.setUint32(4, 36 + pcm.length, true); t(8, "WAVE"); t(12, "fmt "); d.setUint32(16, 16, true); d.setUint16(20, 1, true); d.setUint16(22, 1, true);
    d.setUint32(24, hz, true); d.setUint32(28, hz * 2, true); d.setUint16(32, 2, true); d.setUint16(34, 16, true); t(36, "data"); d.setUint32(40, pcm.length, true); b.set(pcm, 44);
    return b;
  }
  let libre = false;
  function desbloquear() {
    if (actual) return;                 // está hablando: ya está desbloqueado
    if (!libre) {
      libre = true;
      au.src = URL.createObjectURL(new Blob([wav(new Uint8Array(480), 24000)], { type: "audio/wav" }));
      au.play().catch(() => { libre = false; });
    }
    try {
      const ss = window.speechSynthesis;
      if (ss && !ss.speaking && !ss.pending) { const u = new SpeechSynthesisUtterance(" "); u.volume = 0; ss.speak(u); }
    } catch (e) {}
  }

  // Volumen cada 40 ms, para que la orbe se mueva con la voz de verdad
  function envolvente(b) {
    const d = new DataView(b.buffer, b.byteOffset, b.byteLength); let i = 12, hz = 24000, ch = 1, ini = 44, fin = b.length;
    while (i + 8 <= b.length) {
      const id = String.fromCharCode(b[i], b[i + 1], b[i + 2], b[i + 3]), n = d.getUint32(i + 4, true);
      if (id === "fmt ") { ch = d.getUint16(i + 10, true); hz = d.getUint32(i + 12, true); }
      if (id === "data") { ini = i + 8; fin = Math.min(b.length, ini + n); break; }
      i += 8 + n + (n & 1);
    }
    const paso = Math.round(hz * .04) * ch * 2, e = [];
    for (let p = ini; p + paso <= fin; p += paso) { let s = 0, c = 0; for (let q = p; q < p + paso; q += 16) { const v = d.getInt16(q, true) / 32768; s += v * v; c++; } e.push(Math.min(1, Math.sqrt(s / c) * 5)); }
    return e;
  }

  /* ---------- Pedir el audio a Gemini ---------- */
  const clave = () => window.Cerebro ? Cerebro.claveGuardada("gemini") : "";
  const modelosLibres = () => MODELOS.filter(m => !(descanso[m] > Date.now()));
  const puedeHumana = () => op.humana && !!clave() && navigator.onLine !== false && modelosLibres().length > 0;
  function cuerpo(m, texto) {
    const estilo = "Warm, relaxed and conversational, like talking to a close friend, with a touch of dry humor. Accent: " + (ACENTO[op.acento] || ACENTO["es-US"]) + ".";
    const nuevo = m.startsWith("gemini-3.8");
    return {
      contents: [{ role: "user", parts: [nuevo ? { text: texto, speech_metadata: { style: estilo } } : { text: estilo + " Say: " + texto }] }],
      generationConfig: { responseModalities: ["AUDIO"], speechConfig: { voiceConfig: nuevo ? { voice: op.voz } : { prebuiltVoiceConfig: { voiceName: op.voz } } } },
    };
  }
  const guardable = t => t.length <= 60 && !/\d/.test(t);   // "Aquí estoy." sí; la hora, no
  const urlCache = t => location.origin + "/voz-vertice/" + encodeURIComponent([op.voz, op.acento, t].join("|"));
  async function sintetizar(texto, señal) {
    const g = guardable(texto) && window.caches;
    if (g) try { const c = await (await caches.open(CACHE)).match(urlCache(texto)); if (c) return new Uint8Array(await c.arrayBuffer()); } catch (e) {}
    const donde = g ? urlCache(texto) : "";
    for (const m of modelosLibres()) {
      const r = await fetch(API + m + ":generateContent", { method: "POST", signal: señal, headers: { "Content-Type": "application/json", "x-goog-api-key": clave() }, body: JSON.stringify(cuerpo(m, texto)) });
      if (!r.ok) {
        const t = await r.text().catch(() => "");
        descansar(m, r.status === 429 ? (/PerDay/i.test(t) ? 3 * 36e5 : 6e4) : r.status >= 500 ? 6e4 : 36e5);
        continue;
      }
      const j = await r.json(), parte = (((j.candidates || [])[0] || {}).content || {}).parts || [], x = (parte.find(q => q.inlineData) || {}).inlineData;
      if (!x || !x.data) continue;
      let b = Uint8Array.from(atob(x.data), c => c.charCodeAt(0));
      if (String.fromCharCode(b[0], b[1], b[2], b[3]) !== "RIFF") b = wav(b, +(/rate=(\d+)/.exec(x.mimeType || "") || [])[1] || 24000);
      if (g) try {
        const c = await caches.open(CACHE), k = await c.keys();
        if (k.length >= 40) await c.delete(k[0]);
        await c.put(donde, new Response(b, { headers: { "Content-Type": "audio/wav" } }));
      } catch (e) {}
      return b;
    }
    throw new Error("sin voz humana");
  }

  // La primera frase va sola para empezar a hablar antes; el resto llega mientras suena
  function trozos(t) {
    if (t.length < 130) return [t];
    const m = /^.{25,}?[.!?…](?=\s)/.exec(t);
    return m && m[0].length < t.length - 20 ? [m[0], t.slice(m[0].length).trim()] : [t];
  }

  /* ---------- Hablar ---------- */
  let actual = null, env = null;
  function sonar(b, yo) {
    return new Promise((ok, mal) => {
      const u = URL.createObjectURL(new Blob([b], { type: "audio/wav" })), e = envolvente(b);
      let reloj;
      const fin = err => { clearTimeout(reloj); au.onended = au.onerror = null; yo.cortar = null; env = null; URL.revokeObjectURL(u); err ? mal(err) : ok(); };
      yo.cortar = () => { au.pause(); fin(); };
      au.onended = () => fin(); au.onerror = () => fin(new Error("audio"));
      au.src = u; au.preservesPitch = au.webkitPreservesPitch = true; au.defaultPlaybackRate = au.playbackRate = op.velocidad;
      reloj = setTimeout(() => { au.pause(); fin(); }, e.length * 40 / op.velocidad + 5000);  // por si iPadOS no avisa del final
      au.play().then(() => { env = e; yo.empezar(); }, fin);
    });
  }
  async function humana(t, yo) {
    const ctl = new AbortController(); yo.ctl = ctl;
    const partes = trozos(t), p = partes.map(x => sintetizar(x, ctl.signal)); p.forEach(x => x.catch(() => {}));
    yo.falta = t;
    const tope = setTimeout(() => { modelosLibres().forEach(m => descansar(m, 6e4)); ctl.abort(); }, 7000); // va lenta: un minuto con la voz del iPad
    let primero; try { primero = await p[0]; } finally { clearTimeout(tope); }
    if (yo.fin) return "";
    const tope2 = setTimeout(() => ctl.abort(), 20000);
    try {
      await sonar(primero, yo);
      yo.falta = partes[1] || "";
      if (yo.fin || !p[1]) return "";
      try { const b = await p[1]; if (!yo.fin) await sonar(b, yo); return ""; }
      catch (e) { return yo.fin ? "" : partes[1]; }                // lo que falta, con la voz del iPad
    } finally { clearTimeout(tope2); }
  }

  const RARAS = /eddy|flo\b|grandma|grandpa|abuel|reed|rocko|sandy|shelley|eloquence/i;
  const nota = v => { const s = v.name + " " + v.voiceURI; return (/premium/i.test(s) ? 40 : /enhanced|mejorada/i.test(s) ? 30 : /siri|natural|google/i.test(s) ? 20 : 10) - (RARAS.test(s) ? 10 : 0) + (v.lang.replace("_", "-") === op.acento ? 5 : 0); };
  const vocesSistema = () => { try { return speechSynthesis.getVoices().filter(v => /^es/i.test(v.lang)).sort((a, b) => nota(b) - nota(a)); } catch (e) { return []; } };
  // iPadOS corta o pierde los textos largos: mejor frase a frase
  const frases = t => (String(t).match(/[^.!?…]+[.!?…]*\s*/g) || [t]).reduce((a, f) => {
    f = f.trim(); if (!f) return a;
    if (a.length && a[a.length - 1].length + f.length < 160) a[a.length - 1] += " " + f; else a.push(f);
    return a;
  }, []);
  function unaFrase(t, yo, primera) {
    return new Promise(ok => {
      const ss = window.speechSynthesis;
      let u;
      try {
        u = yo.u = new SpeechSynthesisUtterance(t);
        const l = vocesSistema(), v = l.find(x => x.voiceURI === op.sistema) || l[0];
        u.lang = v ? v.lang : op.acento; if (v) u.voice = v; u.rate = op.velocidad;
      } catch (e) { return ok(false); }
      let sono = false, hecho = false;
      const fin = () => { if (hecho) return; hecho = true; clearTimeout(a); clearTimeout(z); yo.cortar = null; ok(sono); };
      const a = setTimeout(() => { if (!sono) { try { ss.cancel(); } catch (e) {} fin(); } }, primera ? 4000 : 3000); // bloqueada hasta el primer toque
      const z = setTimeout(() => { try { ss.cancel(); } catch (e) {} fin(); }, 6000 + t.length * 160 / op.velocidad); // iPadOS a veces no avisa del final
      u.onstart = () => { sono = true; clearTimeout(a); yo.empezar(); };
      u.onend = u.onerror = fin;
      yo.cortar = () => { try { ss.cancel(); } catch (e) {} fin(); };
      // cancel() justo antes de speak() hace que WebKit se trague la frase: solo si hay algo sonando
      try { if (ss.speaking || ss.pending) ss.cancel(); ss.speak(u); } catch (e) { fin(); }
    });
  }
  async function delSistema(t, yo) {
    if (!window.speechSynthesis) return false;
    let alguna = false;
    for (const f of frases(t)) {
      if (yo.fin) break;
      const ok = await unaFrase(f, yo, !alguna);
      if (!ok && !alguna) return false;   // ni la primera sonó: está bloqueada
      alguna = alguna || ok;
    }
    return alguna;
  }

  // Devuelve "humana", "ipad" o "muda" (iPadOS no deja sonar sin un toque previo)
  async function hablar(t, alEmpezar) {
    parar();
    let dicho = false;
    const yo = actual = { fin: false, empezar: () => { if (!dicho) { dicho = true; if (alEmpezar) alEmpezar(); } } };
    let como = "humana", resto = t;
    if (puedeHumana()) { try { resto = await humana(t, yo); } catch (e) { resto = yo.falta != null ? yo.falta : t; } }
    if (!yo.fin && resto) { try { como = (await delSistema(resto, yo)) ? "ipad" : "muda"; } catch (e) { como = "muda"; } }
    if (actual === yo) actual = null;
    return como;
  }
  function parar() {
    const a = actual; actual = null; if (!a) return;
    a.fin = true; if (a.ctl) a.ctl.abort(); if (a.cortar) a.cortar();
  }
  window.Voz = {
    op, VOCES, hablar, parar, desbloquear, vocesSistema, puedeHumana,
    reintentar: () => { descanso = {}; try { localStorage.removeItem(K); } catch (e) {} },
    // 0 a 1 según lo que suena ahora, o null si habla la voz del iPad
    nivel: () => env ? env[Math.floor(au.currentTime * 25)] || 0 : null,
  };
})();
