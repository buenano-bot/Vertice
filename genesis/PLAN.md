# Génesis · plan

Génesis es el cerebro propio de Vértice: un modelo de código abierto que
corre **dentro del iPad**, sin servidor, sin claves y sin límites de uso.
Su trabajo principal es entender lo que dice Bruno y convertirlo en una
acción (el JSON que ya usa `atajos.js`), y además contestar charla breve.

## Decisiones tomadas

| Tema | Decisión | Por qué |
|---|---|---|
| Primera especialidad | Obedecer órdenes | Es donde un modelo pequeño puede ser excelente y se puede puntuar sin dudas |
| Dónde corre | En el iPad, dentro de la web de Vértice | Gratis, sin límites y sin internet una vez descargado. La app nativa necesita un Mac con Xcode |
| Motor | wllama 4 (llama.cpp en WebAssembly) | Funciona en Safari, usa GPU o CPU y carga capas LoRA sueltas |
| Modelo base | Qwen (familia 2.5 / 3, 0,5–0,6B), lo decide la Prueba 1 | Licencia Apache 2.0: se puede modificar y llamar Génesis |
| Entrenamiento | LoRA sobre la base congelada, en Colab o Kaggle gratis | Cabe en GPU gratuita; la capa pesa pocos MB |
| Automejora | Solo cambia su capa LoRA, nunca su código ni el examen | Evita que se rompa o se olvide de quién es |
| Ciclo | Lecciones → capa nueva → examen → se acepta si mejora | Cada versión queda guardada para poder volver atrás |
| Vigilante | Un Qwen grande (7B–14B) congelado, corriendo en Colab | Abierto y con licencia que permite entrenar con sus respuestas |
| Datos de entrenamiento | Del vigilante y de Bruno; nunca escritos por Claude ni ChatGPT | Términos de uso de Anthropic y OpenAI |
| Conocer a Bruno | Una memoria aparte (notas) que Génesis consulta, no metida en los pesos | Un modelo pequeño confunde y olvida datos aprendidos |
| Respaldo | El rotador actual (Gemini, etc.) se queda detrás de Génesis | Para preguntas de cultura general que un modelo pequeño no sabe |

## Fases

> Orden elegido por Bruno (17-12-2026): **entrenar primero** (fases 3 y 4)
> y conectar a Vértice después (fase 2), cuando Génesis ya apruebe.
>
> Cuaderno: [abrir en Colab](https://colab.research.google.com/github/buenano-bot/Vertice/blob/main/genesis/entrenamiento/genesis.ipynb)
> · lógica en `genesis/entrenamiento/genesis_lib.py`

1. **Prueba del iPad** (`genesis/prueba.html`). Mide si el iPad aguanta
   cada candidato, por GPU y por CPU, cuánto tarda en arrancar, a qué
   velocidad habla y cuántas órdenes de Vértice entiende **sin entrenar**.
   Ese número es el punto de partida del examen.
2. **Génesis 0 dentro de Vértice.** Se añade como primera opción en
   `cerebro.js`, con el mejor modelo de la fase 1 y un buen prompt. Si
   no sabe o tarda demasiado, contesta el respaldo. Vértice ya tendría
   cerebro propio, aunque todavía sin entrenar.
3. **El examen.** Un conjunto fijo de órdenes y preguntas de identidad
   ("¿quién eres?"), guardado aparte y nunca usado para entrenar.
   Se puntúa solo.
4. **Primer entrenamiento.** Un cuaderno de Colab que: genera lecciones
   con el vigilante, entrena la capa LoRA, pasa el examen y, si mejora,
   publica la capa nueva (un archivo pequeño) para que Vértice la cargue.
5. **Ciclo de automejora.** Vértice apunta en el iPad las órdenes que
   fallaron o que Bruno corrigió; esas se convierten en lecciones del
   siguiente ciclo. Cada ciclo se lanza abriendo el cuaderno (la GPU
   gratis no funciona sola las 24 horas).
6. **Memoria de Bruno.** Notas que Génesis consulta antes de responder.
7. **Crecer.** Cuando Génesis alcance al vigilante en órdenes, se cambia
   el vigilante por uno mayor, y las lecciones guardadas se reutilizan
   para entrenar un Génesis más grande si algún día hay mejor hardware.

## Límites honestos

- No será Claude ni ChatGPT: será muy bueno en las tareas de Vértice y
  normalito en cultura general.
- El iPad lo **usa**; entrenar requiere la GPU prestada de Colab o Kaggle.
- Velocidad y memoria en el A13 están **sin medir** hasta completar la fase 1.

## Resultado de la fase 1 (iPad 9, iPadOS 27.2.1, 17-12-2026)

| Configuración | Arranque | 1ª orden | Por orden | Generación | Órdenes bien |
|---|---|---|---|---|---|
| Qwen2.5 0.5B · 1 hilo | 4,3 s | 16,3 s | 2,4 s | 11,4 tok/s | 0/6 |
| Qwen3 0.6B · 1 hilo | 7,8 s | 17,6 s | 3,7 s | 10,6 tok/s | 3/6 |
| Qwen3 0.6B · 2 hilos | 7,6 s | 13,4 s | 2,3 s | 8,9 tok/s | 3/6 |
| **Qwen3 0.6B · 4 hilos** | **3,4 s** | **9,9 s** | **2,0 s** | **18,7 tok/s** | **3/6** |
| GPU (WebGPU) | — | — | — | — | se cae (`ggml_backend_webgpu_map_buffer`) |

Decisión: **Qwen3 0.6B Q4_0, CPU con 4 hilos** (multihilo activado con
`genesis/hilos-sw.js`). El iPad lo aguanta sin cerrarse. La descarga
(~430 MB) tarda unos 10 minutos y solo ocurre una vez.
