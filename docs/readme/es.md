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
<p align="center"><strong>Una base de conocimiento personal que da prioridad al almacenamiento local y permite compartir documentos y preferencias con varios agentes de IA.</strong><br>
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

## Funciones principales

- **Búsqueda y consultas.** Indexa archivos Markdown, PDF y de Office en sus carpetas originales. Puedes limitar la búsqueda a un espacio de trabajo y abrir las citas de una respuesta para consultar el texto original.
- **Preferencias.** Registra tus hábitos de trabajo o revisa las sugerencias que surgen de tus conversaciones. Para leer el historial local de un agente externo, Savalet necesita tu permiso para ese cliente. Las sugerencias solo se aplican cuando las apruebas.
- **[Integración con agentes](../agent-connections.md).** Conecta Codex u OpenCode mediante MCP o la CLI. Puedes autorizar la consulta de preferencias o la búsqueda en la biblioteca. Para una tarea puntual, exporta un resumen en Markdown.
- **[Fuentes y traducción](../discovery.md).** Explora arXiv, Hacker News y blogs técnicos. Traduce títulos y resúmenes al chino simplificado con un paquete de idiomas local o el modelo configurado. Guarda artículos como notas con enlaces a las fuentes.
- **Herramientas de escritorio.** Haz preguntas en Chat y revisa los cambios en los archivos antes de aplicarlos en Work. Puedes instalar, desactivar o eliminar por separado los complementos de ventana flotante y terminal.
- **[Núcleo independiente](../core.md).** El servicio `savaletd`, escrito en Rust, basta para buscar documentos, consultar preferencias y preparar resúmenes. El entorno de trabajo puede iniciarse bajo demanda y cerrarse tras un periodo de inactividad.

**Cómo se tratan tus datos.** El índice, el perfil y el historial de conversaciones se guardan en tu equipo. Si utilizas un modelo en la nube o un servicio remoto de análisis de documentos, el proveedor recibe el contenido que debe procesar. Los agentes externos tratan los resultados según su propia configuración. Para escribir archivos se necesita permiso sobre la carpeta de destino y, de forma predeterminada, tu confirmación en cada operación.

[![Savalet en Windows con una respuesta de ejemplo junto al fragmento citado](../../apps/site/public/media/workbench.webp)](https://savalet.infinitescope.site/#ask)

## Instalación y primeros pasos

Descarga el instalador para tu equipo en [GitHub Releases](https://github.com/InfiniteScope/Savalet/releases). Verifica el archivo con `SHA256SUMS` de la misma versión. La interfaz está disponible en inglés y chino simplificado. Para seguir estos pasos en inglés, selecciona **设置 → 外观与语言 → English**. El sitio web y la mayoría de las guías están en chino.

| Plataforma | Arquitectura | Instalación |
| --- | --- | --- |
| [Windows](https://savalet.infinitescope.site/#windows) | x64 | Ejecuta el EXE. Admite [actualizaciones desde la aplicación](../windows-release.md). |
| [macOS](https://savalet.infinitescope.site/#macos) | Apple Silicon, Intel | Abre el DMG y arrastra Savalet a Aplicaciones. [Firma de la versión beta](../desktop-platforms.md#构建与分发) |
| [Ubuntu 24.04](https://savalet.infinitescope.site/#linux) | x64, ARM64 | Abre el DEB con el instalador de software del sistema. |

<details>
<summary>Pedir a tu agente que instale y conecte Savalet (despliega para copiar el mensaje)</summary>

```text
Instala Savalet desde https://github.com/InfiniteScope/Savalet o usa la instalación existente. Conserva mi configuración, conecta Savalet al cliente que estás usando y verifica la conexión. Pídeme permiso antes de acceder a mis archivos privados o credenciales.
```

Haz una copia de la configuración del cliente y añade solo las entradas de Savalet. Reinicia el cliente y revisa la lista de herramientas MCP para comprobar la conexión sin abrir archivos privados. Para la configuración manual, consulta **Settings → Interop**.

</details>

1. En **[Settings → Setup assistant](../setup-assistant.md)**, elige entre usar una API o ejecutar un modelo en tu equipo. Si ya tienes una clave de API, basta con probar y activar un modelo de chat. Puedes configurar la vectorización y la reordenación de resultados más adelante.
2. En el panel derecho, selecciona **Knowledge → Add Folder** y espera a que termine la indexación. Si quitas la carpeta de la biblioteca, los archivos permanecen en el disco.
3. Pulsa **Use** junto a la carpeta, haz una pregunta sobre su contenido y abre una cita para comprobar la fuente. También puedes [conectar tu agente habitual](../../skills/savalet-context/SKILL.md).

## Ejemplo de uso · Preparar una charla técnica

Imagina que tienes 15 minutos para responder a una pregunta en una charla técnica. **¿Nos entiende mejor un agente si recuerda más cosas?**

1. **Reunir fuentes.** Busca artículos sobre la memoria de los agentes en Discover y guarda lo que te interese en la biblioteca. También puedes guardar [estos apuntes de ejemplo](https://savalet.infinitescope.site/#library) como archivo Markdown en una carpeta indexada.
2. **Verificar los datos.** Pregunta a Savalet «¿Qué porcentaje de aciertos obtuvo GPT-4o en LongMemEval con el historial completo y con solo las conversaciones relevantes?». Abre la nota citada y compárala con la [figura 3(b) del artículo](https://arxiv.org/html/2410.10813v2#S3.F3).
3. **Redactar el guion.** Conecta Codex en **Settings → Interop** y dale acceso a las notas y a tus preferencias aprobadas. Si sueles empezar con un problema práctico, pídele que siga ese estilo al presentar los dos resultados.
4. **Preparar las diapositivas.** Guarda el guion definitivo en la biblioteca. Otro agente con acceso al mismo material puede crear la presentación respetando tu preferencia de dedicar cada diapositiva a una sola idea.

Si durante el ensayo ves que se entiende mejor la charla al mostrar primero el gráfico, guarda en **Profile** la preferencia «En las charlas técnicas, presentar los resultados antes de explicar las causas». Otros agentes autorizados podrán aplicarla en tu próxima charla.

[Ver el ejemplo completo, desde la búsqueda de fuentes hasta el ensayo](https://savalet.infinitescope.site/#scenes)

| [Revisa tu perfil y tus preferencias](https://savalet.infinitescope.site/#memory) | [Comprueba qué recibirá el agente](https://savalet.infinitescope.site/#agents) |
| --- | --- |
| ![Perfil en modo oscuro](../../apps/site/public/media/profile-dark.webp) | ![Resumen con las preferencias activas](../../apps/site/public/media/agent.webp) |

## Ejecución desde el código fuente

Necesitas Node.js 24, pnpm y Rust 1.89 o posterior. Ejecuta estos comandos en la raíz del repositorio y abre la dirección que aparece en el registro de inicio.

```sh
pnpm install
cargo build -p savaletd
pnpm build:web
pnpm start
```

Para usar la [aplicación de escritorio](../desktop-platforms.md), sustituye el último comando por `pnpm --filter @savalet/app-desktop dev`. Si trabajas sobre todo con otros agentes, consulta [Núcleo independiente e inicio bajo demanda](../core.md).

Con el entorno local en marcha, usa [Work en la terminal](../cli.md) con `savalet tui` para aprobar cada cambio y reanudar tareas. Los programas de confianza pueden usar `savalet run` para tareas de solo lectura. Cada [consulta externa](../agent-bridge.md) requiere tu aprobación en la terminal de origen.

[Configuración y despliegue](../usage-and-deploy.md) · [Evaluación de la búsqueda](../../eval/README.md) · [Cómo contribuir](../../CONTRIBUTING.md)

---

[Apache-2.0](../../LICENSE) · [Avisos de terceros](../../THIRD_PARTY_NOTICES.md) · Autor [InfiniteScope](https://github.com/InfiniteScope) · [Blog](https://infinitescope.site/) · [Kzxia001@gmail.com](mailto:Kzxia001@gmail.com)
