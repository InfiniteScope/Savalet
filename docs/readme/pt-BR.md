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
<p align="center"><strong>O Savalet organiza seus arquivos e suas preferências no computador. Mesmo que você troque de agente de IA, dá para continuar de onde parou.</strong><br>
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

## No mês que vem, vou dar uma palestra

Recebi um convite para falar por quinze minutos em um encontro sobre grandes modelos de linguagem. Faz algumas semanas que venho estudando como funciona a memória dos agentes de IA. Era uma boa oportunidade para contar o que descobri. Com a ajuda do Codex, cheguei ao título.

**Quanto mais um agente se lembra, melhor ele me entende?**

Depois que conectei o Codex ao Savalet, ele passou a consultar os artigos e as anotações de pesquisa que eu tinha guardado. Ele também conhecia meu jeito de preparar uma palestra. Gosto de começar com um problema real e dedicar boa parte do tempo aos experimentos e à minha leitura dos resultados.

Procurei mais referências no Discover. Usei a tradução offline para ler os resumos em inglês e salvei os artigos científicos e os textos de blogs que queria ler com calma. [Um experimento do LongMemEval](https://arxiv.org/html/2410.10813v2#S3.F3) me surpreendeu. O modelo acertou mais perguntas quando teve acesso apenas às conversas relevantes do que quando leu todo o histórico.

Escrevi o roteiro com o Codex e abri as referências para conferir os números. Para montar os slides, passei para o agente que costumo usar no trabalho. Com o Savalet, ele pôde ler a versão final do roteiro e as notas que escolhi compartilhar. Já sabia que gosto de gráficos grandes, pouco texto e uma ideia por slide.

No ensaio, um colega comentou que só tinha entendido a pergunta de abertura ao ver o gráfico. Então passei o gráfico para o início da apresentação. Depois da palestra, confirmei uma nova preferência no Savalet.

> Em apresentações técnicas, mostre primeiro os resultados do experimento e depois explique por que eles aconteceram.

Na próxima vez, posso seguir essa orientação mesmo que prepare a apresentação com outro agente.

[![Conferindo os dados do roteiro com as anotações de pesquisa no Savalet para Windows](../../apps/site/public/media/workbench.webp)](https://savalet.infinitescope.site/#ask)

*Captura do aplicativo no Windows com arquivos e uma conversa de exemplo. [Acompanhe a preparação da palestra](https://savalet.infinitescope.site/#scenes).*

## Uma biblioteca, várias formas de usar

- **Execute só o necessário.** Um único processo em Rust permite buscar notas, consultar preferências e preparar resumos. No modo sob demanda, o espaço de trabalho abre quando você precisa e fecha após um período de inatividade.
- **Continue usando suas pastas.** Indexe arquivos Markdown, PDF e Office onde eles já estão. Restrinja a busca a um espaço de trabalho. Ao remover uma pasta da biblioteca, os arquivos originais continuam no disco.
- **Decida o que o Savalet deve lembrar.** Suas conversas e correções frequentes servem de base para sugestões de preferências. Você pode revisar, editar e excluir cada uma de acordo com o contexto. Sugestões de agentes externos entram como rascunhos.
- **Escolha o que compartilhar.** Conecte o OpenCode, o Codex CLI ou outro cliente em **Settings → Interop**. Compartilhe apenas preferências ou permita também buscas na biblioteca. Para uma tarefa pontual, revise e exporte um resumo em Markdown.
- **Encontre novas referências.** Acompanhe o arXiv, o Hacker News e blogs de tecnologia no [Discover](../discovery.md). O pacote local traduz títulos e resumos do inglês para o chinês simplificado. Transforme os artigos selecionados em notas com links para as fontes.
- **Escolha suas ferramentas.** Faça perguntas no Chat. No Work, revise as alterações antes de gravá-las nos arquivos. Os plugins oficiais, como a janela flutuante e o terminal, podem ser instalados, desativados e desinstalados separadamente.

| [Revise seu perfil e suas preferências](https://savalet.infinitescope.site/#memory) | [Confira o resumo antes de enviá-lo ao agente](https://savalet.infinitescope.site/#agents) |
| --- | --- |
| ![Perfil no modo escuro](../../apps/site/public/media/profile-dark.webp) | ![Resumo com as preferências ativas](../../apps/site/public/media/agent.webp) |

**Para onde vão seus dados?** O índice, o perfil e o histórico de conversas ficam no seu computador. Ao usar um modelo na nuvem ou um serviço remoto de análise de documentos, o provedor recebe o conteúdo necessário para o processamento. Agentes externos tratam os resultados conforme as próprias configurações. Para gravar arquivos, é preciso ter permissão na pasta de destino. Por padrão, cada gravação pede sua confirmação.

## Instalação e primeiros passos

Se o seu agente puder instalar programas neste dispositivo, copie esta mensagem para a conversa.

```text
Instale o Savalet a partir de https://github.com/InfiniteScope/Savalet ou use a instalação existente. Mantenha minhas configurações, conecte o Savalet ao cliente que você está usando e verifique a conexão. Peça minha autorização antes de acessar arquivos privados ou credenciais.
```

Baixe o instalador para seu computador no [GitHub Releases](https://github.com/InfiniteScope/Savalet/releases). O aplicativo tem interface em inglês e chinês simplificado. Para seguir as instruções em inglês, selecione **设置 → 外观与语言 → English**. O site e a maioria dos guias estão em chinês.

| Plataforma | Arquitetura | Instalação |
| --- | --- | --- |
| [Windows](https://savalet.infinitescope.site/#windows) | x64 | Execute o EXE. As versões estáveis oferecem [atualizações pelo aplicativo](../windows-release.md). |
| [macOS](https://savalet.infinitescope.site/#macos) | Apple Silicon, Intel | Abra o DMG e arraste o Savalet para Aplicativos. [Assinatura da versão beta](../desktop-platforms.md#构建与分发) |
| [Ubuntu 24.04](https://savalet.infinitescope.site/#linux) | x64, ARM64 | Abra o DEB com o instalador de software do sistema. |

1. Em **Settings → Models & RAG**, escolha um modelo de conversa local ou na nuvem, teste a conexão e ative o modelo. Você pode configurar os modelos de vetorização e reordenação mais tarde.
2. No painel à direita, selecione **Knowledge → Add Folder** e aguarde a indexação. Para fazer um teste, copie as [notas de leitura de exemplo](https://savalet.infinitescope.site/#library) para um arquivo Markdown e adicione a pasta onde você o salvou.
3. Selecione **Use** ao lado da pasta. Se usou as notas de exemplo, pergunte “Em qual condição o GPT-4o acertou mais perguntas no experimento do LongMemEval? Cite a fonte.” Abra a referência para conferir o trecho original ou [conecte o agente que você usa no dia a dia](../../skills/savalet-context/SKILL.md).

## Executar a partir do código-fonte

Use Node.js 24, pnpm e Rust 1.89 ou superior. Execute os comandos abaixo na raiz do repositório e abra o endereço exibido no terminal durante a inicialização.

```sh
pnpm install
cargo build -p savaletd
pnpm build:web
pnpm start
```

Para usar o [aplicativo para desktop](../desktop-platforms.md), substitua o último comando por `pnpm --filter @savalet/app-desktop dev`. Se trabalha principalmente com agentes externos, veja como usar o [núcleo independente e a inicialização sob demanda](../core.md).

[Configuração e implantação](../usage-and-deploy.md) · [Avaliação da busca](../../eval/README.md) · [Como contribuir](../../CONTRIBUTING.md)

---

[Apache-2.0](../../LICENSE) · [Avisos de terceiros](../../THIRD_PARTY_NOTICES.md) · Autor [InfiniteScope](https://github.com/InfiniteScope) · [Blog](https://infinitescope.site/) · [Kzxia001@gmail.com](mailto:Kzxia001@gmail.com)
