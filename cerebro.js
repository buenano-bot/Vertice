/* =====================================================================
   cerebro.js · El cerebro de Vertice (rotador de IAs gratuitas)
   ---------------------------------------------------------------------
   Qué hace:
   - Pregunta a la primera IA de la lista que tenga clave y esté libre.
   - Si esa IA dice "agotada" (429), "sin saldo" (402), falla (5xx),
     o tarda demasiado, salta a la siguiente sin que lo notes.
   - Recuerda cuál se agotó y hasta cuándo, aunque cierres Vertice,
     y vuelve a usarla cuando se cumple el plazo.
   - Mantiene una conversación corta (últimos 3 intercambios) para que
     sea rápida y barata, y la olvida tras 5 minutos de silencio.
   - Devuelve solo texto limpio para leerlo en voz alta.

   AVISO IMPORTANTE SOBRE LAS CLAVES:
   Vertice está en GitHub Pages, que es público. Una clave escrita en
   este archivo o en index.html la puede copiar CUALQUIERA (y GitHub
   puede bloquearla o revocarla al verla). Por eso este módulo NO lleva
   claves en el código: se guardan solo en tu iPad (localStorage) con
   Cerebro.pedirClaves(). Así no salen en el repositorio.
   La opción recomendada (gratis): el Worker de Cloudflare de worker.js.
   Guarda las claves en secreto, rota él entre Groq, Gemini, Cerebras y
   Workers AI, y evita el bloqueo de Safari (CORS) que tienen Groq y
   Cerebras. Cuando lo tengas, pega su dirección en la primera entrada
   de la lista de abajo. Mientras tanto, Vertice puede usar Gemini
   directamente con la clave guardada en el iPad.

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

     Si el Worker falla o se queda sin cuota en todas sus IAs, Vertice
     pasa a Gemini directo. Comprueba en la web de Google el nombre
     exacto del modelo antes de usarlo (es un EJEMPLO). */
  const IAS = [
    { id: "worker", nombre: "Mi Worker", sinClave: true,
      url: "",                                   // pega aquí la dirección de tu Worker
      modelo: "auto", ms: 15000 },              // él ya rota por dentro, le damos más tiempo
    { id: "gemini", nombre: "Gemini",            // EJEMPLO: funciona desde Safari
      url: "https://generativelanguage.googleapis.com/v1beta/openai/chat/completions",
      modelo: "gemini-3.5-flash-lite" },
  ];

  /* ---------- 2. Ajustes ---------- */
  const AJ = {
    tiempoPorIA: 9000,        // ms máximos esperando a una IA antes de saltar
    tiempoTotal: 20000,       // ms máximos en total para una pregunta
    maxTokens: 220,           // respuestas cortas = más rápidas
    intercambios: 3,          // cuántos ida-y-vuelta recuerda
    olvidarTras: 5 * 60000,   // ms de silencio tras los que empieza de cero
    maxLetras: 450,           // recorta respuestas largas para la voz
    personalidad:
      "Eres Vertice, un asistente de voz en español que vive en un iPad. " +
      "Hablas con Bruno como una persona: natural, cercano y con algo de humor seco. " +
      "Responde en 1 a 3 frases cortas, sin listas, sin markdown, sin emojis y sin enlaces, " +
      "porque todo se lee en voz alta. Si no sabes algo, dilo.",
  };

  /* ---------- 3. Memoria local (solo en este iPad) ---------- */
  const K_CLAVE = "vertice.clave.";
  const K_ESTADO = "vertice.cerebro.estado";
  const ls = (() => { try { return window.localStorage; } catch (e) { return null; } })();
  const leerJSON = (k, d) => { try { return JSON.parse(ls.getItem(k)) || d; } catch (e) { return d; } };
  const escribir = (k, v) => { try { ls.setItem(k, typeof v === "string" ? v : JSON.stringify(v)); } catch (e) {} };

  let estado = leerJSON(K_ESTADO, {});   // { id: { hasta, motivo, fallos } }
  const guardarEstado = () => escribir(K_ESTADO, estado);
  const claveDe = p => p.clave || (ls && ls.getItem(K_CLAVE + p.id)) || "";

  /* ---------- 4. Cuánto descansar según el error ---------- */
  const MIN = 60000, HORA = 60 * MIN;
  function castigo(p, motivo, retryAfterSeg) {
    const e = estado[p.id] || { fallos: 0 };
    e.fallos = (e.fallos || 0) + 1;
    const n = Math.min(e.fallos - 1, 6);
    let espera;
    if (motivo === "agotada") espera = retryAfterSeg ? retryAfterSeg * 1000 : Math.min(MIN * 2 ** n, 6 * HORA);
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

  /* ---------- 5. Conversación corta ---------- */
  let hist = [], ultima = 0;
  function mensajes(pregunta) {
    if (Date.now() - ultima > AJ.olvidarTras) hist = [];
    const hoy = new Date().toLocaleString("es-ES", { weekday: "long", day: "numeric", month: "long", hour: "numeric", minute: "2-digit" });
    return [{ role: "system", content: AJ.personalidad + " Ahora es " + hoy + "." }]
      .concat(hist, [{ role: "user", content: pregunta }]);
  }

  /* ---------- 6. Limpiar la respuesta para la voz ---------- */
  function limpiar(t) {
    t = String(t || "")
      .replace(/<think>[\s\S]*?(<\/think>|$)/gi, "")  // razonamiento interno de DeepSeek/Qwen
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
    return { model: p.modelo, messages: msgs, max_tokens: AJ.maxTokens, temperature: 0.7, stream: false };
  }
  function leerOpenAI(j) {
    return j && j.choices && j.choices[0] && j.choices[0].message && j.choices[0].message.content;
  }

  async function probar(p, msgs, msMax, señalExterna) {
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
        const ra = parseInt(r.headers.get("retry-after"), 10);
        const motivo =
          r.status === 429 ? "agotada" :
          r.status === 402 ? "sin saldo" :
          (r.status === 401 || r.status === 403) ? "clave rechazada" :
          (r.status === 400 || r.status === 404 || r.status === 422) ? "revisa URL o modelo" :
          "caída (" + r.status + ")";
        return { ok: false, motivo, ra: isFinite(ra) ? ra : 0 };
      }
      const j = await r.json();
      const texto = limpiar((p.leer || leerOpenAI)(j));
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
  async function preguntar(pregunta) {
    if (enCurso) enCurso.abort();               // si hablas encima, manda la última
    const yo = new AbortController();
    enCurso = yo;
    const inicio = Date.now();
    const msgs = mensajes(pregunta);
    const lista = IAS.filter(p => p.url && (p.sinClave || claveDe(p)));
    const candidatas = lista.filter(libre);

    if (!candidatas.length) {
      avisar(lista.length
        ? "IA: todas descansando, " + proximaLibre()
        : "IA: no hay ninguna clave guardada");
      return null;
    }

    for (const p of candidatas) {
      const queda = AJ.tiempoTotal - (Date.now() - inicio);
      if (queda < 1500 || yo.signal.aborted) break;
      avisar("IA: preguntando a " + p.nombre + "…");
      const t0 = Date.now();
      const r = await probar(p, msgs, Math.min(p.ms || AJ.tiempoPorIA, queda), yo.signal);
      if (r.cancelada) return null;
      if (r.ok) {
        if (estado[p.id]) { delete estado[p.id]; guardarEstado(); }
        hist.push({ role: "user", content: pregunta }, { role: "assistant", content: r.texto });
        hist = hist.slice(-AJ.intercambios * 2);
        ultima = Date.now();
        avisar("IA: " + (r.quien ? p.nombre + " → " + r.quien : p.nombre) + " (" + ((Date.now() - t0) / 1000).toFixed(1) + " s)");
        if (enCurso === yo) enCurso = null;
        return r.texto;
      }
      castigo(p, r.motivo, r.ra);
      avisar("IA: " + p.nombre + " " + r.motivo + ", paso a la siguiente");
    }
    if (enCurso === yo) enCurso = null;
    return null;
  }

  function proximaLibre() {
    const t = Math.min.apply(null, IAS.map(p => (estado[p.id] && estado[p.id].hasta) || Infinity));
    if (!isFinite(t)) return "prueba en un rato";
    return "la primera vuelve a las " + new Date(t).toLocaleTimeString("es-ES", { hour: "numeric", minute: "2-digit" });
  }

  /* ---------- 9. Claves y utilidades ---------- */
  function guardarClave(id, clave) {
    if (!ls) return false;
    clave = String(clave || "").trim();
    if (clave) ls.setItem(K_CLAVE + id, clave); else ls.removeItem(K_CLAVE + id);
    delete estado[id]; guardarEstado();       // clave nueva = vuelve a probarla ya
    return true;
  }
  // Pide las claves una por una con ventanitas de Safari.
  // Deja el campo vacío para no cambiar esa; escribe "borrar" para quitarla.
  function pedirClaves() {
    for (const p of IAS) {
      if (p.sinClave || !p.url) continue;
      const tiene = claveDe(p) ? " (ya tiene una guardada)" : "";
      const v = window.prompt("Clave de " + p.nombre + tiene + ".\nVacío = no cambiar · \"borrar\" = quitarla", "");
      if (v === null) break;                  // pulsó Cancelar
      if (v.trim().toLowerCase() === "borrar") guardarClave(p.id, "");
      else if (v.trim()) guardarClave(p.id, v);
    }
    avisar("IA: " + IAS.filter(p => p.url && (p.sinClave || claveDe(p))).length + " lista(s)");
  }

  let avisar = () => {};
  window.Cerebro = {
    IAS, AJ, preguntar, guardarClave, pedirClaves,
    olvidar: () => { hist = []; },
    reiniciarEstado: () => { estado = {}; guardarEstado(); },
    estado: () => JSON.parse(JSON.stringify(estado)),
    alAvisar: fn => { avisar = typeof fn === "function" ? fn : () => {}; },
  };
})();
