<p align="center">
  <a href="../../README.md">简体中文</a> ·
  <a href="en.md">English</a> ·
  <a href="zh-Hant.md">繁體中文</a> ·
  <a href="ja.md">日本語</a> ·
  <a href="ko.md">한국어</a> ·
  <strong>Español</strong> ·
  <a href="fr.md">Français</a> ·
  <a href="pt-BR.md">Português (Brasil)</a>
</p>

<p align="center">
  <picture>
    <source media="(prefers-color-scheme: dark)" srcset="../../assets/brand/savalet-mark-dark.svg">
    <img src="../../assets/brand/savalet-mark-light.svg" alt="" width="76">
  </picture>
</p>
<h1 align="center">Savalet 知侍</h1>
<p align="center"><strong>Savalet organiza tus documentos y preferencias en tu equipo para que puedas cambiar de agente de IA y seguir donde lo dejaste.</strong><br>
El nombre combina dos palabras francesas, <em>savoir</em> (conocimiento) y <em>valet</em> (asistente personal). En chino, 知侍 suena igual que 知识, que significa «conocimiento».</p>
<p align="center">
  <a href="../../LICENSE"><img alt="Licencia Apache-2.0" src="../../assets/brand/badges/license.svg"></a>
  <a href="../core.md"><img alt="Núcleo en Rust" src="../../assets/brand/badges/core.svg"></a>
  <a href="../../apps/desktop/README.md"><img alt="Aplicación de escritorio con Tauri 2" src="../../assets/brand/badges/desktop.svg"></a>
  <a href="../../skills/savalet-context/SKILL.md"><img alt="Acceso para agentes mediante MCP y CLI" src="../../assets/brand/badges/agents.svg"></a>
</p>
<p align="center">
  <a href="https://savalet.infinitescope.site/">Sitio web</a> ·
  <a href="https://savalet.infinitescope.site/#beta">Descargas</a> ·
  <a href="https://savalet.infinitescope.site/#guide">Guía de uso</a> ·
  <a href="https://savalet.infinitescope.site/#faq">Preguntas frecuentes</a> ·
  <a href="../README.md">Documentación técnica</a>
</p>

## El mes que viene doy una charla

Me han invitado a hablar quince minutos en un encuentro sobre grandes modelos de lenguaje. Llevo semanas investigando cómo funciona la memoria de los agentes de IA, así que ya tenía tema. Con ayuda de Codex, di con el título.

**¿Me entiende mejor un agente si recuerda más cosas?**

Al conectar Codex a Savalet, pude darle acceso a los artículos y apuntes que había guardado. También conocía mi forma de preparar una charla. Me gusta partir de un problema real y dedicar buena parte del tiempo a los experimentos y a mi interpretación de los resultados.

Busqué más fuentes en Discover. Usé la traducción sin conexión para leer los resúmenes en inglés y guardé los artículos científicos y las entradas de blogs que quería leer con calma. Me sorprendió [un experimento de LongMemEval](https://arxiv.org/html/2410.10813v2#S3.F3). El modelo acertó más preguntas cuando solo vio las conversaciones pertinentes que cuando leyó todo el historial.

Redacté el guion con Codex y abrí las citas para comprobar las cifras. Para las diapositivas pasé al agente que suelo usar en el trabajo. También estaba conectado a Savalet, así que podía consultar el guion definitivo y las notas que le había autorizado a leer. Ya sabía que prefiero gráficos grandes, poco texto y una sola idea por diapositiva.

Durante el ensayo, alguien del equipo me dijo «Ahora que veo este gráfico, entiendo por qué empezaste con esa pregunta». Moví el gráfico al principio. Después de la charla confirmé una nueva preferencia en Savalet.

> En las charlas técnicas, muestra primero los resultados del experimento y luego explica por qué se producen.

La próxima vez podré mantener ese enfoque aunque prepare la charla con otro agente.

[![Comprobación de las cifras del guion con los apuntes de investigación en Windows](../../apps/site/public/media/workbench.webp)](https://savalet.infinitescope.site/#ask)

*Captura de la aplicación en Windows con documentos y una conversación de ejemplo. [Sigue la preparación de la charla](https://savalet.infinitescope.site/#scenes).*

## Una biblioteca, varias formas de aprovecharla

- **Ejecuta solo lo necesario.** Un único proceso de Rust permite buscar notas, consultar preferencias y preparar resúmenes. Con el inicio bajo demanda, el espacio de trabajo se abre cuando lo necesitas y se cierra tras un periodo de inactividad.
- **Conserva tus carpetas.** Indexa documentos Markdown, PDF y Office donde ya están. Limita las búsquedas a un espacio de trabajo. Al quitar una carpeta de la biblioteca, los originales quedan en el disco.
- **Decide qué recuerda Savalet.** A partir de tus conversaciones y correcciones habituales, Savalet propone preferencias que puedes revisar, editar o eliminar según el contexto. Las sugerencias de agentes externos se guardan primero como borradores.
- **Elige qué compartes.** Conecta OpenCode, Codex CLI u otros clientes en **Settings → Interop**. Puedes compartir solo tus preferencias o permitir también búsquedas en la biblioteca. Para una tarea puntual, revisa y exporta un resumen en Markdown.
- **Encuentra nuevas fuentes.** Sigue arXiv, Hacker News y blogs técnicos en [Discover](../discovery.md). El paquete local traduce títulos y resúmenes del inglés al chino simplificado. Guarda los artículos que elijas como notas con enlaces a las fuentes.
- **Elige tus herramientas.** Haz preguntas en Chat y revisa en Work los cambios propuestos antes de escribir en los archivos. Puedes instalar, desactivar o desinstalar por separado los complementos oficiales, como la ventana flotante y la terminal.

| [Revisa tu perfil y tus preferencias](https://savalet.infinitescope.site/#memory) | [Comprueba qué recibirá el agente](https://savalet.infinitescope.site/#agents) |
| --- | --- |
| ![Perfil en modo oscuro](../../apps/site/public/media/profile-dark.webp) | ![Resumen con las preferencias activas](../../apps/site/public/media/agent.webp) |

**Cómo se tratan tus datos.** El índice, el perfil y el historial de conversaciones se guardan en tu equipo. Si utilizas un modelo en la nube o un servicio remoto de análisis de documentos, el proveedor recibe el contenido que debe procesar. Los agentes externos tratan los resultados según su propia configuración. Para escribir archivos se necesita permiso sobre la carpeta de destino y, de forma predeterminada, tu confirmación en cada operación.

## Instalación y primeros pasos

Si tu agente puede instalar programas en este equipo, copia este mensaje en el chat.

```text
Instala Savalet desde https://github.com/InfiniteScope/Savalet o usa la instalación existente. Conserva mi configuración, conecta Savalet al cliente que estás usando y verifica la conexión. Pídeme permiso antes de acceder a mis archivos privados o credenciales.
```

Descarga el instalador para tu equipo en [GitHub Releases](https://github.com/InfiniteScope/Savalet/releases). La interfaz está disponible en inglés y chino simplificado. Para seguir estos pasos en inglés, selecciona **设置 → 外观与语言 → English**. El sitio web y la mayoría de las guías están en chino.

| Plataforma | Arquitectura | Instalación |
| --- | --- | --- |
| [Windows](https://savalet.infinitescope.site/#windows) | x64 | Ejecuta el EXE. Las versiones estables admiten [actualizaciones desde la aplicación](../windows-release.md). |
| [macOS](https://savalet.infinitescope.site/#macos) | Apple Silicon, Intel | Abre el DMG y arrastra Savalet a Aplicaciones. [Firma de la versión beta](../desktop-platforms.md#构建与分发) |
| [Ubuntu 24.04](https://savalet.infinitescope.site/#linux) | x64, ARM64 | Abre el DEB con el instalador de software del sistema. |

1. En **Settings → Models & RAG**, elige un modelo de chat local o en la nube, prueba la conexión y actívalo. Puedes configurar los modelos de vectores y de reordenación más adelante.
2. En el panel derecho, selecciona **Knowledge → Add Folder** y espera a que termine la indexación. Si quieres probar con un ejemplo, copia [estos apuntes](https://savalet.infinitescope.site/#library) en un archivo Markdown y añade la carpeta que lo contiene.
3. Pulsa **Use** junto a la carpeta. Si usaste los apuntes de ejemplo, pregunta «¿En qué condiciones acertó más preguntas GPT-4o en LongMemEval? Cita la fuente». Abre la cita para leer el pasaje original o [conecta tu agente habitual](../../skills/savalet-context/SKILL.md).

## Ejecución desde el código fuente

Necesitas Node.js 24, pnpm y Rust 1.89 o posterior. Ejecuta estos comandos en la raíz del repositorio y abre la dirección que aparece en el registro de inicio.

```sh
pnpm install
cargo build -p savaletd
pnpm build:web
pnpm start
```

Para usar la [aplicación de escritorio](../desktop-platforms.md), sustituye el último comando por `pnpm --filter @savalet/app-desktop dev`. Si trabajas sobre todo con otros agentes, consulta [Núcleo independiente e inicio bajo demanda](../core.md).

[Configuración y despliegue](../usage-and-deploy.md) · [Evaluación de la búsqueda](../../eval/README.md) · [Cómo contribuir](../../CONTRIBUTING.md)

---

[Apache-2.0](../../LICENSE) · [Avisos de terceros](../../THIRD_PARTY_NOTICES.md) · Autor [InfiniteScope](https://github.com/InfiniteScope) · [Blog](https://infinitescope.site/) · [Kzxia001@gmail.com](mailto:Kzxia001@gmail.com)
