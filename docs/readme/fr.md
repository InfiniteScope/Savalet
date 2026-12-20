<p align="center">
  <a href="../../README.md">简体中文</a> ·
  <a href="en.md">English</a> ·
  <a href="zh-Hant.md">繁體中文</a> ·
  <a href="ja.md">日本語</a> ·
  <a href="ko.md">한국어</a> ·
  <a href="es.md">Español</a> ·
  <strong>Français</strong> ·
  <a href="pt-BR.md">Português (Brasil)</a>
</p>

<p align="center">
  <picture>
    <source media="(prefers-color-scheme: dark)" srcset="../../assets/brand/savalet-mark-dark.svg">
    <img src="../../assets/brand/savalet-mark-light.svg" alt="" width="76">
  </picture>
</p>
<h1 align="center">Savalet 知侍</h1>
<p align="center"><strong>Savalet organise vos documents et vos préférences sur votre ordinateur. Même si vous changez d’agent IA, vous pouvez reprendre le travail là où vous en étiez.</strong><br>
Le nom Savalet réunit les mots <em>savoir</em> et <em>valet</em>. Son nom chinois, 知侍, se prononce comme 知识, qui signifie « connaissance ».</p>
<p align="center">
  <a href="../../LICENSE"><img alt="Licence Apache-2.0" src="../../assets/brand/badges/license.svg"></a>
  <a href="../core.md"><img alt="Cœur en Rust" src="../../assets/brand/badges/core.svg"></a>
  <a href="../../apps/desktop/README.md"><img alt="Application de bureau Tauri 2" src="../../assets/brand/badges/desktop.svg"></a>
  <a href="../../skills/savalet-context/SKILL.md"><img alt="Accès des agents via MCP et la ligne de commande" src="../../assets/brand/badges/agents.svg"></a>
</p>
<p align="center">
  <a href="https://savalet.infinitescope.site/">Site officiel</a> ·
  <a href="https://savalet.infinitescope.site/#beta">Télécharger</a> ·
  <a href="https://savalet.infinitescope.site/#guide">Guide d’utilisation</a> ·
  <a href="https://savalet.infinitescope.site/#faq">Questions fréquentes</a> ·
  <a href="../README.md">Documentation technique</a>
</p>

## Le mois prochain, je donne une conférence

On m’a proposé de prendre la parole pendant quinze minutes lors d’une rencontre sur les grands modèles de langage. Depuis quelques semaines, je m’intéresse à la mémoire des agents IA. L’occasion était toute trouvée. Avec Codex, j’ai choisi ce titre.

**Un agent qui se souvient de plus de choses me comprend-il mieux ?**

Une fois relié à Savalet, Codex pouvait consulter les articles scientifiques et les notes de recherche que j’avais conservés. Il connaissait aussi ma façon de préparer un exposé. J’aime partir d’un problème concret et consacrer du temps aux expériences et à mon interprétation des résultats.

J’ai poursuivi mes recherches dans Discover. Grâce à la traduction hors ligne, j’ai parcouru les résumés en anglais, puis j’ai gardé les publications et les billets de blog à lire à tête reposée. [Une expérience de LongMemEval](https://arxiv.org/html/2410.10813v2#S3.F3) m’a surpris. En ne lisant que les conversations pertinentes, le modèle obtenait un meilleur score qu’avec l’historique complet.

Avec Codex, j’ai rédigé mon texte et vérifié les chiffres en remontant aux sources. Pour les diapositives, j’ai repris l’agent que j’utilise d’habitude. Lui aussi était relié à Savalet. Il pouvait lire la version finale et les notes que j’avais choisi de partager. Il savait que j’aime les grands graphiques, peu de texte et une idée par diapositive.

Pendant la répétition, un collègue m’a dit « Maintenant que je vois ce graphique, je comprends pourquoi tu as posé cette question au début. » J’ai donc déplacé le graphique au début de l’exposé. Après la conférence, j’ai validé une nouvelle préférence dans Savalet.

> Pour un exposé technique, montrer d’abord les résultats de l’expérience, puis expliquer ce qui les a produits.

La prochaine fois, je pourrai garder cette façon de faire, quel que soit l’agent qui m’aidera.

[![Vérification des chiffres de l’exposé à partir des notes de recherche dans Savalet sous Windows](../../apps/site/public/media/workbench.webp)](https://savalet.infinitescope.site/#ask)

*Capture de l’application sous Windows avec des documents et une conversation de démonstration. [Suivre la préparation de l’exposé](https://savalet.infinitescope.site/#scenes).*

## Une bibliothèque, plusieurs usages

- **Lancez uniquement ce dont vous avez besoin.** Un seul processus Rust suffit pour rechercher des notes, consulter vos préférences et préparer une synthèse. En mode à la demande, l’espace de travail s’ouvre quand vous en avez besoin et se ferme après une période d’inactivité.
- **Gardez vos dossiers.** Indexez vos fichiers Markdown, PDF et Office à leur emplacement actuel. Limitez les recherches à un espace de travail. Retirer un dossier de la bibliothèque laisse les originaux sur le disque.
- **Choisissez ce que Savalet retient.** Vos conversations et vos corrections récurrentes lui permettent de suggérer des préférences. Vous pouvez les examiner, les modifier ou les supprimer selon le contexte. Les suggestions des agents externes restent à l’état de brouillon jusqu’à validation.
- **Décidez de ce que vous partagez.** Connectez OpenCode, Codex CLI ou un autre client dans **Settings → Interop**. Partagez uniquement vos préférences ou autorisez aussi la recherche dans la bibliothèque. Pour un besoin ponctuel, relisez puis exportez une synthèse en Markdown.
- **Trouvez de nouvelles sources.** Suivez arXiv, Hacker News et des blogs techniques dans [Discover](../discovery.md). Le module local traduit les titres et les résumés de l’anglais vers le chinois simplifié. Transformez les articles sélectionnés en notes avec un lien vers la source.
- **Choisissez vos outils.** Posez vos questions dans Chat et examinez les modifications proposées dans Work avant leur écriture sur le disque. Les extensions officielles, dont la fenêtre flottante et le terminal, peuvent être installées, désactivées ou désinstallées séparément.

| [Vérifier son profil et ses préférences](https://savalet.infinitescope.site/#memory) | [Prévisualiser la synthèse destinée à l’agent](https://savalet.infinitescope.site/#agents) |
| --- | --- |
| ![Profil en mode sombre](../../apps/site/public/media/profile-dark.webp) | ![Synthèse des seules préférences actives](../../apps/site/public/media/agent.webp) |

**Où vont vos données ?** L’index, le profil et l’historique des conversations sont conservés sur votre ordinateur. Si vous utilisez un modèle en ligne ou un service distant d’analyse de documents, le prestataire reçoit le contenu nécessaire au traitement. Chaque agent externe traite les résultats selon ses propres réglages. L’écriture de fichiers nécessite une autorisation sur le dossier cible et, par défaut, votre confirmation à chaque fois.

## Installation et premiers pas

Si votre agent peut installer des logiciels sur cet appareil, copiez ce message dans la conversation.

```text
Installe Savalet depuis https://github.com/InfiniteScope/Savalet ou utilise la version déjà installée. Conserve mes réglages, connecte Savalet au client que tu utilises et vérifie la connexion. Demande mon accord avant d’accéder à mes fichiers privés ou à mes identifiants.
```

Téléchargez le programme d’installation adapté à votre ordinateur sur [GitHub Releases](https://github.com/InfiniteScope/Savalet/releases). L’interface existe en anglais et en chinois simplifié. Pour suivre les étapes ci-dessous en anglais, choisissez **设置 → 外观与语言 → English**. Le site et la plupart des guides sont en chinois.

| Plateforme | Architecture | Installation |
| --- | --- | --- |
| [Windows](https://savalet.infinitescope.site/#windows) | x64 | Lancez le fichier EXE. Les versions stables proposent les [mises à jour intégrées](../windows-release.md). |
| [macOS](https://savalet.infinitescope.site/#macos) | Apple Silicon, Intel | Ouvrez le DMG et faites glisser Savalet dans Applications. [Signature de la version bêta](../desktop-platforms.md#构建与分发) |
| [Ubuntu 24.04](https://savalet.infinitescope.site/#linux) | x64, ARM64 | Ouvrez le DEB avec le gestionnaire de logiciels du système. |

1. Dans **Settings → Models & RAG**, choisissez un modèle de conversation local ou distant, testez la connexion et activez-le. Vous pourrez configurer la vectorisation et le reclassement des résultats plus tard.
2. Dans le panneau de droite, choisissez **Knowledge → Add Folder** et attendez la fin de l’indexation. Pour faire un essai, copiez [ces notes de lecture](https://savalet.infinitescope.site/#library) dans un fichier Markdown et ajoutez le dossier qui le contient.
3. Cliquez sur **Use** à côté du dossier. Avec les notes d’exemple, demandez « Dans l’expérience LongMemEval, dans quelles conditions GPT-4o a-t-il donné le plus de bonnes réponses ? Cite ta source. » Ouvrez la référence pour lire le passage original ou [connectez votre agent habituel](../../skills/savalet-context/SKILL.md).

## Exécuter Savalet à partir du code source

Prévoyez Node.js 24, pnpm et Rust 1.89 ou une version ultérieure. Exécutez ces commandes à la racine du dépôt, puis ouvrez l’adresse affichée au démarrage.

```sh
pnpm install
cargo build -p savaletd
pnpm build:web
pnpm start
```

Pour lancer [l’application de bureau](../desktop-platforms.md), remplacez la dernière commande par `pnpm --filter @savalet/app-desktop dev`. Si vous utilisez surtout des agents externes, consultez le guide sur le [cœur autonome et le démarrage à la demande](../core.md).

[Configuration et déploiement](../usage-and-deploy.md) · [Évaluation de la recherche](../../eval/README.md) · [Contribuer](../../CONTRIBUTING.md)

---

[Apache-2.0](../../LICENSE) · [Mentions relatives aux logiciels tiers](../../THIRD_PARTY_NOTICES.md) · Par [InfiniteScope](https://github.com/InfiniteScope) · [Blog](https://infinitescope.site/) · [Kzxia001@gmail.com](mailto:Kzxia001@gmail.com)
