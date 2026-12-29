<p align="center">
  <a href="../../README.md">简体中文</a> ·
  <a href="en.md">English</a> ·
  <a href="zh-Hant.md">繁體中文</a> ·
  <a href="ja.md">日本語</a> ·
  <a href="ko.md">한국어</a> ·
  <a href="es.md">Español</a> ·
  <a href="fr.md">Français</a> ·
  <strong>Português (Brasil)</strong>
</p>

<p align="center">
  <picture>
    <source media="(prefers-color-scheme: dark)" srcset="../../assets/brand/savalet-mark-dark.svg">
    <img src="../../assets/brand/savalet-mark-light.svg" alt="" width="76">
  </picture>
</p>
<h1 align="center">Savalet 知侍</h1>
<p align="center"><strong>Uma base de conhecimento pessoal que prioriza o armazenamento local e permite compartilhar documentos e preferências com vários agentes de IA.</strong><br>
O nome combina duas palavras em francês, <em>savoir</em> (conhecimento) e <em>valet</em> (assistente pessoal). Em chinês, 知侍 tem a mesma pronúncia de 知识, que significa “conhecimento”.</p>
<p align="center">
  <a href="../../LICENSE"><img alt="Licença Apache-2.0" src="../../assets/brand/badges/license.svg"></a>
  <a href="../core.md"><img alt="Núcleo em Rust" src="../../assets/brand/badges/core.svg"></a>
  <a href="../../apps/desktop/README.md"><img alt="Aplicativo para desktop com Tauri 2" src="../../assets/brand/badges/desktop.svg"></a>
  <a href="../../skills/savalet-context/SKILL.md"><img alt="Integração com agentes via MCP e CLI" src="../../assets/brand/badges/agents.svg"></a>
</p>
<p align="center">
  <a href="https://savalet.infinitescope.site/">Site oficial</a> ·
  <a href="https://savalet.infinitescope.site/#beta">Baixar</a> ·
  <a href="https://savalet.infinitescope.site/#guide">Guia de uso</a> ·
  <a href="https://savalet.infinitescope.site/#faq">Perguntas frequentes</a> ·
  <a href="../README.md">Documentação técnica</a>
</p>

## Principais recursos

- **Busca e perguntas sobre documentos.** O Savalet indexa arquivos Markdown, PDF e do Office nas pastas de origem. Você pode limitar a busca a um espaço de trabalho e abrir as citações da resposta para conferir os trechos originais.
- **Preferências.** Registre seus hábitos de trabalho ou revise sugestões extraídas das conversas. A leitura do histórico local de agentes externos exige autorização para cada cliente. As sugestões só entram em vigor após sua aprovação.
- **[Integração com agentes](../agent-connections.md).** Conecte o Codex ou o OpenCode via MCP ou pela linha de comando. Autorize consultas às preferências ou buscas na biblioteca. Para uma tarefa pontual, exporte um resumo em Markdown.
- **[Descoberta e tradução](../discovery.md).** Acompanhe o arXiv, o Hacker News e blogs técnicos. Traduza títulos e resumos para chinês simplificado com um pacote de idiomas local ou com o modelo configurado. Salve os artigos como notas com links para as fontes.
- **Ferramentas de desktop.** Faça perguntas no Chat e confira as alterações nos arquivos antes de aplicá-las no Work. Os plugins da janela flutuante e do terminal podem ser instalados, desativados ou removidos separadamente.
- **[Núcleo independente](../core.md).** Para buscar documentos, consultar preferências e preparar resumos, basta executar o serviço `savaletd`, escrito em Rust. A interface pode ser iniciada sob demanda e fechada após um período de inatividade.

**Para onde vão seus dados?** O índice, o perfil e o histórico de conversas ficam no seu computador. Ao usar um modelo na nuvem ou um serviço remoto de análise de documentos, o provedor recebe o conteúdo necessário para o processamento. Agentes externos tratam os resultados conforme as próprias configurações. Para gravar arquivos, é preciso ter permissão na pasta de destino. Por padrão, cada gravação pede sua confirmação.

[![Savalet no Windows com uma resposta de exemplo ao lado do trecho citado](../../apps/site/public/media/workbench.webp)](https://savalet.infinitescope.site/#ask)

## Instalação e primeiros passos

Baixe o instalador para seu computador no [GitHub Releases](https://github.com/InfiniteScope/Savalet/releases). Confira o arquivo com o `SHA256SUMS` da mesma versão. O aplicativo tem interface em inglês e chinês simplificado. Para seguir as instruções em inglês, selecione **设置 → 外观与语言 → English**. O site e a maioria dos guias estão em chinês.

| Plataforma | Arquitetura | Instalação |
| --- | --- | --- |
| [Windows](https://savalet.infinitescope.site/#windows) | x64 | Execute o EXE. O Savalet permite [atualizações pelo aplicativo](../windows-release.md). |
| [macOS](https://savalet.infinitescope.site/#macos) | Apple Silicon, Intel | Abra o DMG e arraste o Savalet para Aplicativos. [Assinatura da versão beta](../desktop-platforms.md#构建与分发) |
| [Ubuntu 24.04](https://savalet.infinitescope.site/#linux) | x64, ARM64 | Abra o DEB com o instalador de software do sistema. |

<details>
<summary>Pedir ao seu agente que instale e conecte o Savalet (expanda para copiar a mensagem)</summary>

```text
Instale o Savalet a partir de https://github.com/InfiniteScope/Savalet ou use a instalação existente. Mantenha minhas configurações, conecte o Savalet ao cliente que você está usando e verifique a conexão. Peça minha autorização antes de acessar arquivos privados ou credenciais.
```

Faça uma cópia da configuração do cliente e adicione apenas as entradas do Savalet. Reinicie o cliente e confira a lista de ferramentas MCP para verificar a conexão sem abrir arquivos privados. Para configurar manualmente, acesse **Settings → Interop**.

</details>

1. Em **[Settings → Setup assistant](../setup-assistant.md)**, escolha entre usar uma API ou executar um modelo no seu computador. Se já tiver uma chave de API, basta testar e ativar um modelo de conversa para começar. Você pode configurar a vetorização e a reordenação dos resultados depois.
2. No painel à direita, selecione **Knowledge → Add Folder** e aguarde a indexação. Se você remover a pasta da biblioteca, os arquivos originais continuarão no disco.
3. Selecione **Use** ao lado da pasta, faça uma pergunta sobre o conteúdo e abra uma citação para conferir a fonte. Você também pode [conectar seu agente habitual](../../skills/savalet-context/SKILL.md).

## Exemplo de uso · Preparar uma palestra técnica

Imagine que você tenha 15 minutos para responder a uma pergunta em um encontro de tecnologia. **Um agente nos entende melhor quando se lembra de mais coisas?**

1. **Pesquisar fontes.** Use o Discover para encontrar artigos sobre a memória dos agentes e salve as informações úteis na biblioteca. Para testar, salve estas [notas de leitura](https://savalet.infinitescope.site/#library) em um arquivo Markdown numa pasta indexada.
2. **Conferir os dados.** Pergunte ao Savalet “No LongMemEval, qual foi a taxa de acerto do GPT-4o ao ler o histórico completo e ao ler apenas as conversas relevantes?” Abra a nota citada e compare os números com a [figura 3(b) do artigo](https://arxiv.org/html/2410.10813v2#S3.F3).
3. **Escrever o roteiro.** Conecte o Codex em **Settings → Interop** e autorize o acesso às notas e às preferências aprovadas. Se você costuma começar com um problema prático, peça que ele siga essa abordagem ao apresentar os dois resultados.
4. **Criar os slides.** Salve o roteiro final na biblioteca. Um agente de apresentações com acesso ao mesmo material pode usá-lo para criar os slides de acordo com sua preferência de apresentar uma ideia por slide.

Se no ensaio a explicação ficar mais clara com o gráfico logo no começo, registre em **Profile** a preferência “Em palestras técnicas, mostrar os resultados antes de explicar as causas”. Outros agentes autorizados poderão usá-la nas próximas apresentações.

[Veja o exemplo completo, da pesquisa ao ensaio](https://savalet.infinitescope.site/#scenes)

| [Revise seu perfil e suas preferências](https://savalet.infinitescope.site/#memory) | [Confira o resumo antes de enviá-lo ao agente](https://savalet.infinitescope.site/#agents) |
| --- | --- |
| ![Perfil no modo escuro](../../apps/site/public/media/profile-dark.webp) | ![Resumo com as preferências ativas](../../apps/site/public/media/agent.webp) |

## Executar a partir do código-fonte

Use Node.js 24, pnpm e Rust 1.89 ou superior. Execute os comandos abaixo na raiz do repositório e abra o endereço exibido no terminal durante a inicialização.

```sh
pnpm install
cargo build -p savaletd
pnpm build:web
pnpm start
```

Para usar o [aplicativo para desktop](../desktop-platforms.md), substitua o último comando por `pnpm --filter @savalet/app-desktop dev`. Se trabalha principalmente com agentes externos, veja como usar o [núcleo independente e a inicialização sob demanda](../core.md).

Com o ambiente local em execução, use [Work no terminal](../cli.md) com `savalet tui` para aprovar cada alteração e retomar tarefas. Programas confiáveis podem usar `savalet run` para tarefas somente de leitura. Cada [consulta externa](../agent-bridge.md) exige sua aprovação no terminal de origem.

[Configuração e implantação](../usage-and-deploy.md) · [Avaliação da busca](../../eval/README.md) · [Como contribuir](../../CONTRIBUTING.md)

---

[Apache-2.0](../../LICENSE) · [Avisos de terceiros](../../THIRD_PARTY_NOTICES.md) · Autor [InfiniteScope](https://github.com/InfiniteScope) · [Blog](https://infinitescope.site/) · [Kzxia001@gmail.com](mailto:Kzxia001@gmail.com)
