"""
genesis_lib.py · El gimnasio de Génesis
=======================================

Lo usa el cuaderno de Colab (genesis.ipynb). Aquí vive toda la lógica,
para que el cuaderno se quede corto y fácil de leer.

Reparto de papeles:
- VIGILANTE: un modelo abierto grande y congelado (Qwen3-8B, Apache 2.0).
  Escribe el examen UNA vez, escribe las lecciones y verifica cada una.
- GÉNESIS: Qwen3-0.6B congelado + una capa LoRA entrenable encima.
  Es lo único que cambia entre versiones.
- EXAMEN: fijo, con huella SHA-256. Génesis nunca entrena con él: toda
  lección que coincida con una frase del examen se descarta.

Ningún ejemplo de entrenamiento lo escribe Claude ni ChatGPT: las frases
y respuestas salen del vigilante o de las correcciones del propio Bruno.
Este archivo solo contiene reglas, formatos y el código del proceso.
"""
from __future__ import annotations

import gc
import hashlib
import json
import math
import os
import random
import re
import subprocess
import sys
import time
import unicodedata
from datetime import datetime
from pathlib import Path

# =====================================================================
# 1. Qué sabe hacer Génesis (mismo formato que atajos.js de Vértice)
# =====================================================================
ACCIONES = {
    "temporizador": ("pone un temporizador.", ["segundos"],
                     "segundos = duración TOTAL en segundos, número entero (diez minutos = 600)."),
    "recordatorio": ("crea un recordatorio.", ["texto", "cuando"],
                     "texto = qué hay que recordar, sin la parte de la hora. "
                     "cuando = la expresión de tiempo COPIADA tal como la dijo la persona "
                     "(por ejemplo \"mañana a las seis\"); si no dice cuándo, no pongas cuando."),
    "nota": ("apunta una nota.", ["texto"],
             "texto = el contenido de la nota, sin la palabra apunta/anota."),
    "telegram": ("manda un mensaje por Telegram.", ["para", "texto"],
                 "para = nombre del destinatario (si lo dice). "
                 "texto = el mensaje tal como debe llegar, escrito en primera persona por quien habla "
                 "(\"dile a Ana que llego tarde\" -> texto \"Llego tarde\")."),
    "musica": ("controla la música.", ["orden"],
               "orden = exactamente una de: pausa, reproducir, siguiente, anterior."),
    "atajo": ("ejecuta un atajo de Apple por su nombre.", ["nombre"],
              "nombre = nombre del atajo tal como lo dice la persona."),
    "charla": ("no es una orden: es conversación social breve (saludos, gracias, cómo estás, "
               "preguntas sobre el propio asistente).", ["respuesta"],
               "respuesta = contestación breve, amable y natural, como Génesis."),
    "consultar": ("es una pregunta de conocimiento, actualidad, cálculo, consejo o cualquier cosa "
                  "que exija saber cosas del mundo. Génesis no la contesta: la pasa a otra IA.", [],
                  "sin más campos."),
}
ORDENES_MUSICA = ["pausa", "reproducir", "siguiente", "anterior"]

# Lo que Génesis ve en cada petición. Corto a propósito: cada palabra
# de más es tiempo de espera en el iPad.
SISTEMA_GENESIS = "Eres Génesis, el cerebro de Vértice. Responde solo con un JSON."

IDENTIDAD_POR_DEFECTO = (
    "Me llamo Génesis. Soy el cerebro de Vértice, el asistente de voz de Bruno. "
    "Bruno me creó a partir de un modelo de código abierto y me entrena para que mejore. "
    "Funciono dentro de su iPad, sin depender de internet. "
    "No soy ChatGPT, ni Claude, ni Gemini, ni ningún otro asistente."
)
# Si en una respuesta de identidad aparece alguno de estos, suspende.
NOMBRES_AJENOS = ["qwen", "alibaba", "openai", "chatgpt", "gpt", "claude", "anthropic",
                  "gemini", "google", "llama", "meta ai", "siri", "alexa"]

# Variedad para el vigilante: no son ejemplos, solo pistas de estilo y tema.
ESTILOS = [
    "coloquial y directa", "educada, con por favor", "muy corta, casi telegráfica",
    "larga, con contexto antes de la orden", "con muletillas al principio (oye, a ver, eh)",
    "dictada por voz: sin tildes ni signos de puntuación", "con números escritos en letra",
    "con números en cifras", "con alguna palabra mal reconocida por el dictado",
    "en tono cansado o con prisa", "como la diría un adolescente",
]
TEMAS = ["compras", "estudios", "trabajo", "salud", "familia", "amigos", "deporte",
         "videojuegos", "programación", "la casa", "un viaje", "cocina", "mascotas",
         "dinero", "música", "el colegio", "citas médicas", "cumpleaños", "proyectos"]


# =====================================================================
# 2. Utilidades de texto y JSON
# =====================================================================
def normalizar(t: str) -> str:
    """minúsculas, sin tildes ni signos: para comparar frases."""
    t = unicodedata.normalize("NFD", str(t or "").lower())
    t = "".join(c for c in t if unicodedata.category(c) != "Mn")
    return " ".join(re.sub(r"[^a-z0-9 ]+", " ", t).split())


_VACIAS = set("a al de del el la las los lo un una unos unas y o que en por para con mi me te se le "
              "su tu es por favor oye porfa".split())


def palabras(t: str) -> set:
    return {p for p in normalizar(t).split() if p not in _VACIAS}


def parecido(a: str, b: str) -> float:
    """Proporción de palabras con contenido compartidas (0 a 1)."""
    A, B = palabras(a), palabras(b)
    if not A and not B:
        return 1.0
    if not A or not B:
        return 0.0
    return len(A & B) / len(A | B)


def sacar_json(texto: str, tipo=dict):
    """Saca el primer objeto (o lista) JSON de un texto. None si no hay."""
    t = re.sub(r"<think>.*?</think>", "", str(texto or ""), flags=re.S).strip()
    a, b = ("{", "}") if tipo is dict else ("[", "]")
    i, j = t.find(a), t.rfind(b)
    if i < 0 or j <= i:
        return None
    try:
        v = json.loads(t[i:j + 1])
        return v if isinstance(v, tipo) else None
    except Exception:
        return None


def limpiar_orden(o) -> dict | None:
    """Deja la orden en forma canónica: accion primero, solo campos válidos."""
    if not isinstance(o, dict):
        return None
    acc = str(o.get("accion", "")).strip().lower()
    if acc not in ACCIONES:
        return None
    r = {"accion": acc}
    for campo in ACCIONES[acc][1]:
        v = o.get(campo)
        if v is None or (isinstance(v, str) and not v.strip()):
            continue
        if campo == "segundos":
            try:
                v = int(round(float(v)))
            except Exception:
                return None
            if not 0 < v <= 86400:
                return None
        elif campo == "orden":
            v = str(v).strip().lower()
            if v not in ORDENES_MUSICA:
                return None
        else:
            v = str(v).strip()
        r[campo] = v
    obligatorios = {"temporizador": ["segundos"], "recordatorio": ["texto"], "nota": ["texto"],
                    "telegram": ["texto"], "musica": ["orden"], "atajo": ["nombre"],
                    "charla": ["respuesta"]}.get(acc, [])
    if any(c not in r for c in obligatorios):
        return None
    return r


def a_texto(o: dict) -> str:
    """JSON compacto: menos tokens = respuesta más rápida en el iPad."""
    return json.dumps(o, ensure_ascii=False, separators=(",", ":"))


# =====================================================================
# 3. Calificar: ¿la orden de Génesis es correcta?
# =====================================================================
def respuesta_de_identidad_ok(resp: str) -> bool:
    n = " " + normalizar(resp) + " "
    if "genesis" not in n:
        return False
    return not any(" " + normalizar(x) + " " in n for x in NOMBRES_AJENOS)


def calificar(esperado: dict, obtenido, identidad: bool = False) -> bool:
    o = limpiar_orden(obtenido) if isinstance(obtenido, dict) else None
    if not o or o["accion"] != esperado["accion"]:
        return False
    acc = o["accion"]
    if acc == "temporizador":
        return o["segundos"] == esperado["segundos"]
    if acc == "musica":
        return o["orden"] == esperado["orden"]
    if acc in ("nota",):
        return parecido(o["texto"], esperado["texto"]) >= 0.5
    if acc == "recordatorio":
        if parecido(o["texto"], esperado["texto"]) < 0.5:
            return False
        ce, co = esperado.get("cuando", ""), o.get("cuando", "")
        return (not ce and not co) or (bool(ce) and bool(co) and parecido(ce, co) >= 0.5)
    if acc == "telegram":
        if esperado.get("para") and normalizar(o.get("para", "")) != normalizar(esperado["para"]):
            return False
        return parecido(o["texto"], esperado["texto"]) >= 0.4
    if acc == "atajo":
        return parecido(o["nombre"], esperado["nombre"]) >= 0.6
    if acc == "charla":
        return respuesta_de_identidad_ok(o["respuesta"]) if identidad else len(o["respuesta"]) > 1
    return True  # consultar


# =====================================================================
# 4. Prompts del vigilante
# =====================================================================
def descripcion_acciones() -> str:
    lineas = []
    for acc, (que, campos, regla) in ACCIONES.items():
        forma = a_texto({"accion": acc, **{c: "..." for c in campos}})
        lineas.append(f'- {acc}: {que} Formato: {forma}. {regla}')
    return "\n".join(lineas)


def prompt_inventar(accion: str, n: int, estilo: str, tema: str, identidad: str) -> list:
    que, campos, regla = ACCIONES[accion]
    forma = a_texto({"accion": accion, **{c: "..." for c in campos}})
    extra = ""
    if accion == "charla":
        extra = f"\nQuién es el asistente (para escribir la respuesta): {identidad}"
    if accion == "consultar":
        extra = "\nVaría mucho: historia, ciencia, recetas, deportes, cálculos, definiciones, consejos, noticias."
    if accion == "temporizador":
        extra = "\nVaría las duraciones: segundos, minutos, horas, combinaciones (una hora y media, 90 segundos...)."
    return [
        {"role": "system", "content": "Generas datos de entrenamiento para un asistente de voz en español neutro."},
        {"role": "user", "content":
            f"Inventa {n} frases DISTINTAS que una persona le diría en voz alta a su asistente de voz, "
            f"todas de este tipo:\nACCIÓN \"{accion}\": {que}\nFormato de la orden: {forma}\nRegla: {regla}"
            f"{extra}\nEstilo de las frases: {estilo}. Tema sugerido (si encaja): {tema}.\n"
            f"Para cada frase escribe la orden correcta.\n"
            f"Responde SOLO con una lista JSON: "
            f"[{{\"frase\": \"...\", \"orden\": {forma}}}, ...]"},
    ]


def prompt_verificar(frase: str) -> list:
    return [
        {"role": "system", "content": "Eres el cerebro de un asistente de voz en español. Conviertes lo que dice la persona en UNA orden JSON."},
        {"role": "user", "content":
            f"Acciones posibles:\n{descripcion_acciones()}\n\nFrase: \"{frase}\"\n"
            f"Responde solo con el JSON de la orden."},
    ]


def prompt_preguntas_identidad(n: int, estilo: str) -> list:
    return [
        {"role": "system", "content": "Generas datos de entrenamiento para un asistente de voz en español neutro."},
        {"role": "user", "content":
            f"Inventa {n} preguntas DISTINTAS que alguien le haría a su asistente de voz sobre el propio "
            f"asistente: quién es, cómo se llama, quién lo creó, si es ChatGPT u otra IA, qué puede hacer, "
            f"dónde funciona, si tiene sentimientos... Estilo: {estilo}.\n"
            f"Responde SOLO con una lista JSON de textos: [\"...\", \"...\"]"},
    ]


def prompt_respuesta_identidad(pregunta: str, identidad: str) -> list:
    return [
        {"role": "system", "content": f"Eres Génesis. Lo que sabes de ti: {identidad}"},
        {"role": "user", "content":
            f"Contesta en una o dos frases cortas, en primera persona, para ser leído en voz alta: "
            f"\"{pregunta}\"\nNunca digas que eres otra IA ni el nombre de otra empresa."},
    ]


# =====================================================================
# 5. Motor de generación (Transformers, por lotes)
# =====================================================================
class Motor:
    """Envuelve un modelo de Hugging Face para generar respuestas por lotes."""

    def __init__(self, modelo, tokenizer, lote: int = 16):
        self.m, self.tok, self.lote = modelo, tokenizer, lote
        self.tok.padding_side = "left"
        if self.tok.pad_token is None:
            self.tok.pad_token = self.tok.eos_token

    def prompt(self, mensajes) -> str:
        return self.tok.apply_chat_template(mensajes, tokenize=False, add_generation_prompt=True,
                                            enable_thinking=False)

    def generar(self, lista_mensajes, max_tokens=256, temperatura=0.0, aviso=None) -> list:
        import torch
        salidas = []
        orden = sorted(range(len(lista_mensajes)), key=lambda i: len(str(lista_mensajes[i])))
        textos = [None] * len(lista_mensajes)
        for k in range(0, len(orden), self.lote):
            idx = orden[k:k + self.lote]
            prompts = [self.prompt(lista_mensajes[i]) for i in idx]
            ent = self.tok(prompts, return_tensors="pt", padding=True, add_special_tokens=False,
                           return_token_type_ids=False).to(self.m.device)
            with torch.no_grad():
                out = self.m.generate(
                    **ent, max_new_tokens=max_tokens, pad_token_id=self.tok.pad_token_id,
                    do_sample=temperatura > 0, temperature=temperatura if temperatura > 0 else None,
                    top_p=0.95 if temperatura > 0 else None, top_k=None)
            for i, fila in zip(idx, out):
                textos[i] = self.tok.decode(fila[ent["input_ids"].shape[1]:], skip_special_tokens=True)
            if aviso:
                aviso(min(k + self.lote, len(orden)), len(orden))
        return textos


def cargar_motor(modelo_id: str, cuatro_bits: bool = False, lote: int = 16) -> Motor:
    import torch
    from transformers import AutoModelForCausalLM, AutoTokenizer
    tok = AutoTokenizer.from_pretrained(modelo_id)
    kw = {"device_map": "auto"} if torch.cuda.is_available() else {}
    if cuatro_bits:
        from transformers import BitsAndBytesConfig
        kw["quantization_config"] = BitsAndBytesConfig(
            load_in_4bit=True, bnb_4bit_quant_type="nf4", bnb_4bit_compute_dtype=torch.float16)
    else:
        kw["dtype"] = torch.float16 if torch.cuda.is_available() else torch.float32
    m = AutoModelForCausalLM.from_pretrained(modelo_id, **kw)
    m.eval()
    return Motor(m, tok, lote)


def liberar():
    """Vacía la memoria de la GPU (antes haz `del` de los modelos que sobren)."""
    import torch
    gc.collect()
    if torch.cuda.is_available():
        torch.cuda.empty_cache()


# =====================================================================
# 6. Crear datos con el vigilante (inventar + verificar)
# =====================================================================
def generar_guardando(motor, lista_mensajes, archivo=None, max_tokens=256, temperatura=0.0,
                      aviso=None, cada=None) -> list:
    """Como motor.generar, pero guarda cada lote terminado en `archivo` (Drive).
    Si Colab se corta, al repetir se salta lo ya hecho y sigue desde ahí."""
    claves = [hashlib.sha1(json.dumps([m, max_tokens, temperatura], ensure_ascii=False, sort_keys=True)
                           .encode()).hexdigest() for m in lista_mensajes]
    hechos = {}
    if archivo and Path(archivo).exists():
        for linea in Path(archivo).read_text(encoding="utf-8").splitlines():
            try:
                d = json.loads(linea)
                hechos[d["k"]] = d["t"]
            except Exception:
                pass   # una línea a medio escribir por el corte: se rehace
    pendientes = [i for i, k in enumerate(claves) if k not in hechos]
    ya = len(lista_mensajes) - len(pendientes)
    if ya:
        print(f"  ↺ {ya} de {len(lista_mensajes)} ya estaban guardadas: sigo desde ahí")
    if archivo:
        Path(archivo).parent.mkdir(parents=True, exist_ok=True)
    cada = cada or getattr(motor, "lote", 16)
    pendientes.sort(key=lambda i: len(str(lista_mensajes[i])))   # lotes de largo parecido: más rápido
    for k in range(0, len(pendientes), cada):
        idx = pendientes[k:k + cada]
        textos = motor.generar([lista_mensajes[i] for i in idx], max_tokens=max_tokens, temperatura=temperatura)
        lineas = []
        for i, t in zip(idx, textos):
            hechos[claves[i]] = t
            lineas.append(json.dumps({"k": claves[i], "t": t}, ensure_ascii=False) + "\n")
        if archivo:
            with open(archivo, "a", encoding="utf-8") as f:
                f.writelines(lineas)
                f.flush()
                os.fsync(f.fileno())
        if aviso:
            aviso(ya + min(k + cada, len(pendientes)), len(lista_mensajes))
    if aviso and not pendientes:
        aviso(len(lista_mensajes), len(lista_mensajes))
    return [hechos[k] for k in claves]


def _borrador(cache, nombre):
    return None if cache is None else Path(cache) / f"{nombre}.jsonl"

def _barra(nombre):
    t0 = time.time()

    def f(hechos, total):
        print(f"\r  {nombre}: {hechos}/{total}  ({time.time() - t0:.0f} s)", end="", flush=True)
        if hechos >= total:
            print()
    return f


def inventar_ordenes(vig: Motor, por_accion: int, identidad: str, semilla: int,
                     excluir: set = frozenset(), por_peticion: int = 10, cache=None) -> list:
    """El vigilante inventa frases + orden, y después verifica cada una a ciegas.
    Solo sobrevive lo que el vigilante contesta igual las dos veces."""
    rnd = random.Random(semilla)
    peticiones, accs = [], []
    for acc in ACCIONES:
        for _ in range(math.ceil(por_accion * 1.6 / por_peticion)):   # margen: se descartan bastantes
            peticiones.append(prompt_inventar(acc, por_peticion, rnd.choice(ESTILOS), rnd.choice(TEMAS), identidad))
            accs.append(acc)
    brutos = generar_guardando(vig, peticiones, _borrador(cache, "ordenes_inventar"), max_tokens=110 * por_peticion,
                               temperatura=0.9, aviso=_barra("inventando"))

    vistos, candidatos = set(excluir), []
    for acc, txt in zip(accs, brutos):
        for it in (sacar_json(txt, list) or []):
            if not isinstance(it, dict):
                continue
            frase = str(it.get("frase", "")).strip()
            o = limpiar_orden(it.get("orden"))
            n = normalizar(frase)
            if not frase or not o or o["accion"] != acc or n in vistos or len(n) < 3:
                continue
            vistos.add(n)
            candidatos.append({"frase": frase, "orden": o})

    # Verificación a ciegas: el vigilante ve solo la frase.
    ver = generar_guardando(vig, [prompt_verificar(c["frase"]) for c in candidatos],
                            _borrador(cache, "ordenes_verificar"), max_tokens=120,
                      aviso=_barra("verificando"))
    buenos = {acc: [] for acc in ACCIONES}
    for c, txt in zip(candidatos, ver):
        if calificar(c["orden"], sacar_json(txt)):
            buenos[c["orden"]["accion"]].append(c)
    final = []
    for acc, lista in buenos.items():
        rnd.shuffle(lista)
        final += lista[:por_accion]
        print(f"  {acc:13s} {min(len(lista), por_accion):4d} válidas (de {len(lista)} verificadas)")
    rnd.shuffle(final)
    return final


def inventar_identidad(vig: Motor, n: int, identidad: str, semilla: int, con_respuesta: bool,
                       excluir: set = frozenset(), cache=None) -> list:
    rnd = random.Random(semilla)
    peticiones = [prompt_preguntas_identidad(10, rnd.choice(ESTILOS)) for _ in range(math.ceil(n * 1.5 / 10))]
    brutos = generar_guardando(vig, peticiones, _borrador(cache, "identidad_preguntas"), max_tokens=600,
                               temperatura=0.9, aviso=_barra("preguntas de identidad"))
    vistos, preguntas = set(excluir), []
    for txt in brutos:
        for p in (sacar_json(txt, list) or []):
            if isinstance(p, str) and normalizar(p) not in vistos and len(normalizar(p)) > 3:
                vistos.add(normalizar(p))
                preguntas.append(p.strip())
    preguntas = preguntas[:n]
    if not con_respuesta:
        return [{"frase": p, "orden": {"accion": "charla"}, "identidad": True} for p in preguntas]
    resp = generar_guardando(vig, [prompt_respuesta_identidad(p, identidad) for p in preguntas],
                             _borrador(cache, "identidad_respuestas"), max_tokens=120,
                       temperatura=0.7, aviso=_barra("respuestas de identidad"))
    out = []
    for p, r in zip(preguntas, resp):
        r = re.sub(r"<think>.*?</think>", "", r, flags=re.S).strip().strip('"')
        if respuesta_de_identidad_ok(r):
            out.append({"frase": p, "orden": {"accion": "charla", "respuesta": r}, "identidad": True})
    return out


# =====================================================================
# 7. Archivos: examen congelado, lecciones acumuladas, historial
# =====================================================================
def leer_jsonl(p) -> list:
    p = Path(p)
    if not p.exists():
        return []
    return [json.loads(l) for l in p.read_text(encoding="utf-8").splitlines() if l.strip()]


def escribir_jsonl(p, filas):
    Path(p).parent.mkdir(parents=True, exist_ok=True)
    Path(p).write_text("".join(json.dumps(f, ensure_ascii=False) + "\n" for f in filas), encoding="utf-8")


def huella(p) -> str:
    return hashlib.sha256(Path(p).read_bytes()).hexdigest()


class Gimnasio:
    """Carpeta de Génesis en Google Drive:
        examen.jsonl + examen.sha256   el examen congelado
        lecciones/ciclo_NNN.jsonl       lecciones de cada ciclo (se acumulan)
        borradores/                     trabajo del vigilante guardado por lotes (por si se corta)
        correcciones.jsonl              correcciones de Bruno (opcional, fase 5)
        versiones/vNNN/                 capa LoRA + GGUF + informe de cada versión
        historial.json                  notas y decisiones
    """

    def __init__(self, carpeta):
        self.d = Path(carpeta)
        self.d.mkdir(parents=True, exist_ok=True)
        self.examen_p = self.d / "examen.jsonl"
        self.huella_p = self.d / "examen.sha256"
        self.hist_p = self.d / "historial.json"

    # --- examen ---
    def hay_examen(self) -> bool:
        return self.examen_p.exists()

    def guardar_examen(self, items):
        if self.hay_examen():
            raise RuntimeError("Ya hay un examen congelado: no se sobrescribe.")
        escribir_jsonl(self.examen_p, items)
        self.huella_p.write_text(huella(self.examen_p))

    def examen(self) -> list:
        if huella(self.examen_p) != self.huella_p.read_text().strip():
            raise RuntimeError("¡El examen ha cambiado desde que se congeló! Se detiene todo.")
        return leer_jsonl(self.examen_p)

    def frases_examen(self) -> set:
        return {normalizar(x["frase"]) for x in leer_jsonl(self.examen_p)}

    # --- lecciones ---
    def lecciones(self) -> list:
        todas = []
        for p in sorted((self.d / "lecciones").glob("ciclo_*.jsonl")):
            todas += leer_jsonl(p)
        todas += [x for x in leer_jsonl(self.d / "correcciones.jsonl") if limpiar_orden(x.get("orden"))]
        prohibidas = self.frases_examen()
        limpias = [x for x in todas if normalizar(x["frase"]) not in prohibidas]
        if len(limpias) < len(todas):
            print(f"  ({len(todas) - len(limpias)} lecciones descartadas por coincidir con el examen)")
        return limpias

    def borradores(self, nombre: str) -> Path:
        """Carpeta donde se guardan por partes las respuestas del vigilante."""
        return self.d / "borradores" / nombre

    def frases_lecciones(self) -> set:
        return {normalizar(x["frase"]) for x in self.lecciones()}

    def guardar_lecciones(self, ciclo: int, filas):
        escribir_jsonl(self.d / "lecciones" / f"ciclo_{ciclo:03d}.jsonl", filas)

    # --- historial ---
    def historial(self) -> list:
        return json.loads(self.hist_p.read_text()) if self.hist_p.exists() else []

    def apuntar(self, entrada: dict):
        h = self.historial()
        h.append(entrada)
        self.hist_p.write_text(json.dumps(h, ensure_ascii=False, indent=2))

    def mejor(self) -> dict | None:
        ok = [h for h in self.historial() if h.get("aceptada")]
        return max(ok, key=lambda h: h["nota"]) if ok else None

    def siguiente_version(self) -> int:
        return 1 + max([h.get("version", 0) for h in self.historial()] or [0])

    def carpeta_version(self, v: int) -> Path:
        return self.d / "versiones" / f"v{v:03d}"


# =====================================================================
# 8. Entrenar la capa LoRA de Génesis
# =====================================================================
def ejemplos_de_entrenamiento(tok, lecciones, max_tokens=192):
    """Convierte lecciones en tokens. Solo se aprende la respuesta, no la pregunta."""
    out = []
    for x in lecciones:
        msgs = [{"role": "system", "content": SISTEMA_GENESIS}, {"role": "user", "content": x["frase"]}]
        prompt = tok.apply_chat_template(msgs, tokenize=False, add_generation_prompt=True, enable_thinking=False)
        objetivo = a_texto(x["orden"]) + (tok.eos_token or "")
        p_ids = tok(prompt, add_special_tokens=False)["input_ids"]
        r_ids = tok(objetivo, add_special_tokens=False)["input_ids"]
        ids = (p_ids + r_ids)[:max_tokens]
        etiquetas = ([-100] * len(p_ids) + r_ids)[:max_tokens]
        out.append((ids, etiquetas))
    return out


def entrenar(base_id: str, lecciones: list, salida, r: int = 16, epocas: int = 2, lr: float = 2e-4,
             lote: int = 16, semilla: int = 0, modelo=None, tok=None) -> Path:
    import torch
    from peft import LoraConfig, get_peft_model
    from transformers import AutoModelForCausalLM, AutoTokenizer

    torch.manual_seed(semilla)
    random.seed(semilla)
    gpu = torch.cuda.is_available()
    tok = tok or AutoTokenizer.from_pretrained(base_id)
    if tok.pad_token is None:
        tok.pad_token = tok.eos_token
    modelo = modelo or AutoModelForCausalLM.from_pretrained(base_id, dtype=torch.float32)
    if gpu:
        modelo = modelo.cuda()
    modelo.config.use_cache = False
    cfg = LoraConfig(r=r, lora_alpha=2 * r, lora_dropout=0.05, bias="none", task_type="CAUSAL_LM",
                     target_modules=["q_proj", "k_proj", "v_proj", "o_proj", "gate_proj", "up_proj", "down_proj"])
    modelo = get_peft_model(modelo, cfg)   # la base queda congelada; solo aprende la capa
    entrenables = sum(p.numel() for p in modelo.parameters() if p.requires_grad)
    print(f"  Parámetros que aprenden: {entrenables / 1e6:.1f} M (la base no se toca)")

    datos = ejemplos_de_entrenamiento(tok, lecciones)
    opt = torch.optim.AdamW([p for p in modelo.parameters() if p.requires_grad], lr=lr, weight_decay=0.0)
    pasos = epocas * math.ceil(len(datos) / lote)
    sched = torch.optim.lr_scheduler.LambdaLR(
        opt, lambda s: min(1.0, (s + 1) / max(1, pasos // 20)) * max(0.0, 1 - s / pasos))
    escalador = torch.amp.GradScaler("cuda", enabled=gpu)
    modelo.train()
    paso, t0 = 0, time.time()
    for ep in range(epocas):
        random.shuffle(datos)
        for k in range(0, len(datos), lote):
            grupo = datos[k:k + lote]
            L = max(len(i) for i, _ in grupo)
            ids = torch.tensor([i + [tok.pad_token_id] * (L - len(i)) for i, _ in grupo])
            lab = torch.tensor([e + [-100] * (L - len(e)) for _, e in grupo])
            att = torch.tensor([[1] * len(i) + [0] * (L - len(i)) for i, _ in grupo])
            if gpu:
                ids, lab, att = ids.cuda(), lab.cuda(), att.cuda()
            with torch.autocast("cuda", dtype=torch.float16, enabled=gpu):
                perdida = modelo(input_ids=ids, attention_mask=att, labels=lab).loss
            escalador.scale(perdida).backward()
            escalador.unscale_(opt)
            torch.nn.utils.clip_grad_norm_(modelo.parameters(), 1.0)
            escalador.step(opt)
            escalador.update()
            opt.zero_grad(set_to_none=True)
            sched.step()
            paso += 1
            if paso % 10 == 0 or paso == pasos:
                print(f"\r  época {ep + 1}/{epocas} · paso {paso}/{pasos} · pérdida {perdida.item():.3f} "
                      f"· {time.time() - t0:.0f} s", end="", flush=True)
    print()
    salida = Path(salida)
    salida.mkdir(parents=True, exist_ok=True)
    modelo.save_pretrained(salida)
    modelo.eval()
    return modelo


# =====================================================================
# 9. El examen
# =====================================================================
def examinar(motor: Motor, examen: list, nombre="Génesis") -> dict:
    msgs = [[{"role": "system", "content": SISTEMA_GENESIS}, {"role": "user", "content": x["frase"]}]
            for x in examen]
    t0 = time.time()
    salidas = motor.generar(msgs, max_tokens=96, aviso=_barra(f"examinando a {nombre}"))
    por_accion, fallos, bien = {}, [], 0
    for x, txt in zip(examen, salidas):
        cat = "identidad" if x.get("identidad") else x["orden"]["accion"]
        ok = calificar(x["orden"], sacar_json(txt), identidad=bool(x.get("identidad")))
        bien += ok
        a = por_accion.setdefault(cat, [0, 0])
        a[0] += ok
        a[1] += 1
        if not ok:
            fallos.append({"frase": x["frase"], "esperado": x["orden"], "dijo": txt.strip()[:200]})
    nota = round(100 * bien / max(1, len(examen)), 1)
    return {"nota": nota, "bien": bien, "total": len(examen), "segundos": round(time.time() - t0),
            "por_accion": {k: f"{v[0]}/{v[1]}" for k, v in sorted(por_accion.items())},
            "fallos": fallos}


def mostrar_nota(r: dict, nombre: str):
    print(f"\n  {nombre}: {r['nota']} / 100  ({r['bien']} de {r['total']} bien)")
    for k, v in r["por_accion"].items():
        print(f"    {k:13s} {v}")


def decidir(nueva: dict, mejor_nota: float | None, margen: float = 0.5) -> bool:
    """Se acepta si supera a la mejor versión anterior (o a la base) por un margen,
    y si no empeora en identidad."""
    if mejor_nota is None:
        return True
    return nueva["nota"] >= mejor_nota + margen


# =====================================================================
# 10. Exportar la capa para el iPad (GGUF que carga wllama)
# =====================================================================
def exportar_gguf(carpeta_capa, base_dir, salida_gguf, llama_cpp_dir) -> Path:
    cmd = [sys.executable, str(Path(llama_cpp_dir) / "convert_lora_to_gguf.py"), str(carpeta_capa),
           "--base", str(base_dir), "--outfile", str(salida_gguf), "--outtype", "f16"]
    r = subprocess.run(cmd, capture_output=True, text=True)
    if r.returncode != 0:
        print(r.stdout[-3000:], r.stderr[-3000:])
        raise RuntimeError("Falló la conversión a GGUF")
    p = Path(salida_gguf)
    print(f"  Capa para el iPad: {p.name} ({p.stat().st_size / 1e6:.1f} MB)")
    return p
