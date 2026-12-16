/* =====================================================================
   atajos.js · El puente entre Vertice y los Atajos de Apple
   ---------------------------------------------------------------------
   Qué hace:
   - Reconoce frases de acción ("pon un temporizador de 10 minutos",
     "recuérdame comprar pan a las 6", "apunta que…", "manda por
     Telegram a Ana que…", "pausa la música", "ejecuta el atajo X").
   - Si la frase no la entiende, la IA del cerebro puede devolver una
     orden en JSON y este módulo la valida.
   - Convierte la orden en un enlace shortcuts://run-shortcut que
     ejecuta UN SOLO atajo maestro llamado "Vertice" en la app Atajos,
     pasándole la orden como texto JSON. El atajo decide qué hacer.
   - Todo está apagado hasta que lo enciendas en Ajustes > Atajos de
     Apple, para que nada cambie antes de crear el atajo maestro.

   Orden que recibe el atajo "Vertice" (siempre texto JSON):
     {"accion":"temporizador","segundos":600}
     {"accion":"recordatorio","texto":"Comprar pan","cuando":"2026-12-16 18:00"}  (cuando es opcional)
     {"accion":"nota","texto":"Idea para Vertice: …"}
     {"accion":"telegram","para":"Ana","texto":"Llego en 10 minutos"}           (para es opcional)
     {"accion":"musica","orden":"pausa|reproducir|siguiente|anterior"}
   Y una especial que no pasa por el maestro:
     {"accion":"atajo","nombre":"Modo estudio"}  → ejecuta ese atajo tuyo

   Necesita cargarse DESPUÉS de cerebro.js.
   ===================================================================== */
(function () {
  "use strict";

  const MAESTRO = "Vertice";                 // nombre exacto del atajo maestro
  const K_ON = "vertice.atajos.on";
  const K_DIR = "vertice.atajos.directo";
  const ls = (() => { try { return window.localStorage; } catch (e) { return null; } })();
  const lee = k => { try { return ls && ls.getItem(k) === "1"; } catch (e) { return false; } };
  const pon = (k, v) => { try { ls && ls.setItem(k, v ? "1" : "0"); } catch (e) {} };

  const activo = () => lee(K_ON);
  const directo = () => lee(K_DIR);

  /* ---------- Utilidades de texto y fechas ---------- */
  const dos = n => String(n).padStart(2, "0");
  const fmt = d => d.getFullYear() + "-" + dos(d.getMonth() + 1) + "-" + dos(d.getDate()) + " " + dos(d.getHours()) + ":" + dos(d.getMinutes());
  const FECHA_OK = /^\d{4}-\d{2}-\d{2} \d{2}:\d{2}$/;
  const mayus = s => s ? s.charAt(0).toUpperCase() + s.slice(1) : s;
  // minúsculas y sin signos, pero conservando tildes y eñes
  const limpio = s => String(s || "").toLowerCase()
    .replace(/[¿?¡!.,;:"“”«»()]/g, " ").replace(/\s+/g, " ").trim();
  const sinTildes = s => s.normalize("NFD").replace(/[̀-ͯ]/g, "");

  // "cinco minutos" → "5 minutos", "media hora" → "30 minutos"
  const NUM = { un: 1, uno: 1, una: 1, dos: 2, tres: 3, cuatro: 4, cinco: 5, seis: 6, siete: 7, ocho: 8,
    nueve: 9, diez: 10, once: 11, doce: 12, trece: 13, catorce: 14, quince: 15, dieciseis: 16, "dieciséis": 16,
    diecisiete: 17, dieciocho: 18, diecinueve: 19, veinte: 20, veinticinco: 25, treinta: 30,
    cuarenta: 40, cincuenta: 50, sesenta: 60, noventa: 90 };
  const PAL = Object.keys(NUM).sort((a, b) => b.length - a.length).join("|");
  function numeros(t) {
    return t
      .replace(/\b(una|1) hora y media\b/g, "90 minutos")
      .replace(/\bmedia hora\b/g, "30 minutos")
      .replace(new RegExp("\\b(" + PAL + ")\\b(?=\\s*(segundo|minuto|hora))", "g"), w => NUM[w])
      .replace(new RegExp("\\b(a las|a la)\\s+(" + PAL + ")\\b", "g"), (m, a, w) => a + " " + NUM[w]);
  }

  /* ---------- Sacar la hora de un recordatorio ---------- */
  const DIAS = ["domingo", "lunes", "martes", "miercoles", "jueves", "viernes", "sabado"];
  // Devuelve { cuando: "AAAA-MM-DD HH:MM" | "", resto: texto sin la hora }
  function cuandoDe(t, ahora) {
    ahora = ahora || new Date();
    let resto = t, d = null, m;

    if ((m = /\b(?:en|dentro de)\s+(\d+)\s*(minuto|hora)s?\b/.exec(resto))) {
      d = new Date(ahora.getTime() + (+m[1]) * (m[2] === "hora" ? 3600000 : 60000));
      resto = resto.replace(m[0], " ");
    } else {
      let dia = 0, diaTxt = "";
      // "de la mañana" es la hora, no el día: lo tapo antes de buscar "mañana"
      const tapado = resto.replace(/de la mañana/g, "de la ######");
      if (/\bpasado mañana\b/.test(tapado)) { dia = 2; diaTxt = "pasado mañana"; }
      else if (/\bmañana\b/.test(tapado)) { dia = 1; diaTxt = "mañana"; }
      else if ((m = /\b(hoy|esta noche|esta tarde)\b/.exec(resto))) { dia = 0; diaTxt = m[0]; }
      else if ((m = /\b(?:el|este|el próximo)\s+(lunes|martes|mi[eé]rcoles|jueves|viernes|s[aá]bado|domingo)\b/.exec(resto))) {
        dia = (DIAS.indexOf(sinTildes(m[1])) - ahora.getDay() + 7) % 7 || 7; diaTxt = m[0];
      }
      // el iPad escribe "6:30", y limpio() lo deja en "6 30"
      const h = /\ba las?\s+(\d{1,2})(?:(?::|\s+y\s+)(\d{1,2}|media|cuarto)\b|\s+(\d{2})\b|\s+menos\s+(cuarto|\d{1,2})\b)?(?:\s*(de la mañana|de la tarde|de la noche|am|pm|a m|p m)\b)?/.exec(resto);
      if (h) {
        let hh = +h[1];
        const min = h[2] || h[3], resta = h[4] === "cuarto" ? 15 : +h[4] || 0, franja = h[5] || "";
        const mm = min === "media" ? 30 : min === "cuarto" ? 15 : min ? +min : 0;
        const tarde = /tarde|noche|pm|p m/.test(franja) || /esta (tarde|noche)/.test(diaTxt);
        const manana = /mañana|am|a m/.test(franja);
        if (tarde && hh < 12) hh += 12;
        if (manana && hh === 12) hh = 0;
        if (hh > 23 || mm > 59) return { cuando: "", resto: t };
        d = new Date(ahora); d.setSeconds(0, 0); d.setHours(hh, mm);
        d.setDate(d.getDate() + dia);
        if (resta) d.setMinutes(d.getMinutes() - resta);
        // "mañana a las 3" casi nunca son las 3 de la madrugada
        if (dia && !franja && hh >= 1 && hh <= 6) d.setHours(d.getHours() + 12);
        // Sin "de la tarde": la próxima vez que llegue esa hora
        if (!dia && !franja && !/esta/.test(diaTxt) && d <= ahora) {
          if (hh < 12) { d.setHours(d.getHours() + 12); }
          if (d <= ahora) { if (hh < 12) d.setHours(d.getHours() - 12); d.setDate(d.getDate() + 1); }
        }
        resto = resto.replace(h[0], " ");
      } else if (dia) {
        d = new Date(ahora); d.setSeconds(0, 0); d.setDate(d.getDate() + dia); d.setHours(9, 0); // mañana sin hora → 9:00
      } else if (/esta/.test(diaTxt)) {
        d = new Date(ahora); d.setHours(/noche/.test(diaTxt) ? 21 : 17, 0, 0, 0);
        if (d <= ahora) d = null;
      }
      if (diaTxt) {
        const k = resto.replace(/de la mañana/g, "de la ######").indexOf(diaTxt);
        if (k >= 0) resto = resto.slice(0, k) + " " + resto.slice(k + diaTxt.length);
      }
    }
    resto = resto.replace(/\s+/g, " ").replace(/^(que|de|para)\s+/, "").replace(/\s+(que|de|para)$/, "").trim();
    return { cuando: d ? fmt(d) : "", resto };
  }

  /* ---------- Validar una orden (venga de mí o de la IA) ---------- */
  function validar(o) {
    if (!o || typeof o !== "object" || typeof o.accion !== "string") return null;
    const a = sinTildes(o.accion.toLowerCase().trim());
    const txt = v => String(v == null ? "" : v).replace(/\s+/g, " ").trim().slice(0, 300);
    if (a === "temporizador") {
      let s = Number(o.segundos);
      if (!(s > 0) && Number(o.minutos) > 0) s = Number(o.minutos) * 60;
      s = Math.round(s);
      return s > 0 && s <= 86400 ? { accion: "temporizador", segundos: s } : null;
    }
    if (a === "recordatorio") {
      const texto = mayus(txt(o.texto));
      const cuando = FECHA_OK.test(txt(o.cuando)) ? txt(o.cuando) : "";
      return texto ? { accion: "recordatorio", texto, cuando } : null;
    }
    if (a === "nota") {
      const texto = mayus(txt(o.texto));
      return texto ? { accion: "nota", texto } : null;
    }
    if (a === "telegram") {
      const texto = txt(o.texto), para = txt(o.para).slice(0, 60).replace(/(^|\s)(\S)/g, (m, a, b) => a + b.toUpperCase());
      return texto ? { accion: "telegram", para, texto: mayus(texto) } : null;
    }
    if (a === "musica") {
      const ord = sinTildes(txt(o.orden).toLowerCase());
      return ["pausa", "reproducir", "siguiente", "anterior"].includes(ord) ? { accion: "musica", orden: ord } : null;
    }
    if (a === "atajo") {
      const nombre = txt(o.nombre).slice(0, 80);
      const texto = txt(o.texto);
      return nombre ? (texto ? { accion: "atajo", nombre, texto } : { accion: "atajo", nombre }) : null;
    }
    return null;
  }

  /* ---------- Frases que entiendo sin IA ---------- */
  // forzar = entender la frase aunque los Atajos estén apagados (para avisarte)
  function interpretar(raw, ahora, forzar) {
    if (!activo() && !forzar) return null;
    const t0 = limpio(raw), t = numeros(t0);
    let m;

    // Ejecutar cualquier atajo tuyo por su nombre
    if ((m = /\b(?:ejecuta|ejecutar|corre|lanza|activa|abre)\s+(?:el\s+)?atajo\s+(.+)/.exec(t0))) {
      const orig = String(raw).replace(/[.!?¡¿]+$/g, "");
      const i = orig.toLowerCase().lastIndexOf(m[1].split(" ")[0]);
      return validar({ accion: "atajo", nombre: i >= 0 ? orig.slice(i).trim() : m[1] });
    }
    // Temporizador real (el del reloj del iPad, sigue aunque cierres Vertice)
    if ((m = /\b(?:temporizador|timer|cronómetro|cuenta atrás)\b.*?(\d+)\s*(segundo|minuto|hora)s?/.exec(t)) ||
        (m = /^(?:pon(?:me)?|avísame en|avísame dentro de)\s+(\d+)\s*(segundo|minuto|hora)s?$/.exec(t))) {
      const k = { segundo: 1, minuto: 60, hora: 3600 }[m[2]];
      return validar({ accion: "temporizador", segundos: +m[1] * k });
    }
    // Recordatorios
    if ((m = /\b(?:recuérdame|recuerdame|pon(?:me)? un recordatorio(?: para)?|crea un recordatorio(?: para)?|añade un recordatorio(?: para)?)\s+(.+)/.exec(t))) {
      const c = cuandoDe(m[1], ahora);
      return validar({ accion: "recordatorio", texto: c.resto, cuando: c.cuando });
    }
    // Notas
    if ((m = /^(?:apunta|anota|toma nota|crea una nota|haz una nota|guarda una nota)(?:\s+(?:que|de|esto))?\s+(.+)/.exec(t0))) {
      return validar({ accion: "nota", texto: m[1] });
    }
    // Telegram (solo si dices "Telegram"; si no, se lo dejo a la IA)
    if (/\btelegram\b/.test(t0) && /\b(manda|mándale|mandale|envía|envia|envíale|enviale|escribe|escríbele|escribele|dile)\b/.test(t0)) {
      m = /\ba\s+(.+?)\s+(?:por telegram\s+)?(?:que|diciendo(?: que)?|:)\s+(.+)/.exec(t0.replace(/\s+por telegram\b/, ""));
      if (m) return validar({ accion: "telegram", para: m[1].replace(/\b(un mensaje|mensaje)\b/g, "").trim(), texto: m[2] });
      return null;
    }
    // Música
    if (/\b(pausa|para|detén|deten|quita)\s+(la\s+)?(música|musica|canción|cancion)\b|^pausa$/.test(t0)) return validar({ accion: "musica", orden: "pausa" });
    if (/\b(siguiente canción|siguiente cancion|pasa la canción|pasa la cancion|salta la canción|salta la cancion|otra canción|otra cancion)\b/.test(t0)) return validar({ accion: "musica", orden: "siguiente" });
    if (/\b(canción anterior|cancion anterior|la anterior canción)\b/.test(t0)) return validar({ accion: "musica", orden: "anterior" });
    if (/\b(reanuda|sigue con|continúa|continua|pon)\s+la\s+(música|musica)\b/.test(t0)) return validar({ accion: "musica", orden: "reproducir" });
    return null;
  }

  /* ---------- Órdenes que manda la IA ---------- */
  // Busca un {"accion": …} en lo que contestó la IA
  function desdeIA(txt) {
    const s = String(txt || ""), i = s.indexOf("{"), j = s.lastIndexOf("}");
    if (i < 0 || j <= i || !/"accion"/.test(s)) return null;
    try { return validar(JSON.parse(s.slice(i, j + 1))); } catch (e) { return null; }
  }

  /* ---------- Qué dice Vertice y a dónde va ---------- */
  function decir(o) {
    if (o.accion === "temporizador") {
      const s = o.segundos, h = Math.floor(s / 3600), mi = Math.floor(s % 3600 / 60), se = s % 60;
      const p = [];
      if (h) p.push(h + (h === 1 ? " hora" : " horas"));
      if (mi) p.push(mi + (mi === 1 ? " minuto" : " minutos"));
      if (se) p.push(se + (se === 1 ? " segundo" : " segundos"));
      return "Temporizador de " + p.join(" y ") + ".";
    }
    if (o.accion === "recordatorio") {
      if (!o.cuando) return "Te apunto el recordatorio: " + o.texto + ".";
      const d = new Date(o.cuando.replace(" ", "T"));
      const hoy = new Date(); hoy.setHours(0, 0, 0, 0);
      const dif = Math.round((new Date(d).setHours(0, 0, 0, 0) - hoy) / 864e5);
      const dia = dif === 0 ? "hoy" : dif === 1 ? "mañana" : "el " + d.toLocaleDateString("es-ES", { weekday: "long", day: "numeric" });
      const hh = d.getHours(), h12 = hh % 12 || 12, mm = d.getMinutes();
      const franja = hh < 12 ? "de la mañana" : hh < 19 ? "de la tarde" : "de la noche";
      const hora = (h12 === 1 ? "a la 1" : "a las " + h12) + (mm ? ":" + dos(mm) : "") + " " + franja;
      return "Te recuerdo " + o.texto.charAt(0).toLowerCase() + o.texto.slice(1) + ", " + dia + " " + hora + ".";
    }
    if (o.accion === "nota") return "Lo apunto en Notas.";
    if (o.accion === "telegram") return "Preparo el mensaje" + (o.para ? " para " + o.para : "") + ". Tú lo envías.";
    if (o.accion === "musica") return { pausa: "Pauso la música.", reproducir: "Sigue la música.", siguiente: "Siguiente canción.", anterior: "Canción anterior." }[o.orden];
    if (o.accion === "atajo") return "Ejecuto tu atajo " + o.nombre + ".";
    return "Hecho.";
  }

  function url(o) {
    const e = encodeURIComponent;
    if (o.accion === "atajo") {
      return "shortcuts://run-shortcut?name=" + e(o.nombre) + (o.texto ? "&input=text&text=" + e(o.texto) : "");
    }
    return "shortcuts://run-shortcut?name=" + e(MAESTRO) + "&input=text&text=" + e(JSON.stringify(o));
  }

  // { say, url } listo para index.html
  function preparar(o) {
    if (!activo()) return { say: "Eso lo hago con los Atajos de Apple, pero están apagados. Enciéndelos en Ajustes." };
    return { say: decir(o) + (directo() ? "" : " Toca la pantalla y lo hago."), url: url(o) };
  }

  /* ---------- Enseñar a la IA a pedir acciones ---------- */
  const INSTR =
    " Puedes hacer cosas en el iPad con los Atajos de Apple. Si Bruno te pide una de estas acciones," +
    " responde SOLO con una línea JSON y nada más:" +
    ' {"accion":"temporizador","segundos":N}' +
    ' | {"accion":"recordatorio","texto":"qué recordar","cuando":"AAAA-MM-DD HH:MM"} (cuando es opcional)' +
    ' | {"accion":"nota","texto":"lo que hay que apuntar"}' +
    ' | {"accion":"telegram","para":"nombre","texto":"el mensaje, con sus palabras"}' +
    ' | {"accion":"musica","orden":"pausa|reproducir|siguiente|anterior"}' +
    ' | {"accion":"atajo","nombre":"nombre del atajo"} (si dice ejecutar un atajo concreto).' +
    " Si no es ninguna de esas, contesta normal, sin JSON.";
  if (window.Cerebro && Cerebro.AJ) {
    let base = Cerebro.AJ.personalidad;
    Object.defineProperty(Cerebro.AJ, "personalidad", {
      configurable: true,
      get() { return activo() ? base + INSTR + " Fecha y hora exactas ahora: " + fmt(new Date()) + "." : base; },
      set(v) { base = v; },
    });
  }

  window.Atajos = {
    MAESTRO, activo, directo,
    encender: v => pon(K_ON, v), directoSi: v => pon(K_DIR, v),
    interpretar, desdeIA, validar, preparar, url, decir, cuandoDe, numeros, limpio,
  };
})();
