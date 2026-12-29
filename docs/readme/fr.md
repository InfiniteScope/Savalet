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
<p align="center"><strong>Une base de connaissances personnelle qui privilégie le stockage local et permet de partager documents et préférences avec plusieurs agents IA.</strong><br>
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

## Principales fonctionnalités

- **Recherche documentaire.** Savalet indexe les fichiers Markdown, PDF et Office dans leurs dossiers d’origine. Vous pouvez limiter la recherche à un espace de travail et ouvrir les références d’une réponse pour lire les passages cités.
- **Préférences.** Enregistrez vos habitudes de travail ou examinez les suggestions tirées de vos conversations. La lecture de l’historique local des agents externes nécessite une autorisation par client. Les suggestions prennent effet après votre validation.
- **[Intégration des agents](../agent-connections.md).** Connectez Codex ou OpenCode via MCP ou en ligne de commande. Autorisez la consultation des préférences ou la recherche dans la bibliothèque. Pour un partage ponctuel, exportez une synthèse en Markdown.
- **[Veille et traduction](../discovery.md).** Parcourez arXiv, Hacker News et des blogs techniques. Traduisez les titres et résumés en chinois simplifié à l’aide d’un module local ou du modèle configuré. Enregistrez les articles sous forme de notes avec un lien vers la source.
- **Application de bureau.** Posez vos questions dans Chat et vérifiez les modifications de fichiers dans Work avant de les appliquer. Les extensions de fenêtre flottante et de terminal peuvent être installées, désactivées ou supprimées séparément.
- **[Cœur autonome](../core.md).** Le service `savaletd`, écrit en Rust, suffit pour rechercher des documents, consulter les préférences et préparer des synthèses. L’espace de travail peut s’ouvrir à la demande et se fermer après une période d’inactivité.

**Où vont vos données ?** L’index, le profil et l’historique des conversations sont conservés sur votre ordinateur. Si vous utilisez un modèle en ligne ou un service distant d’analyse de documents, le prestataire reçoit le contenu nécessaire au traitement. Chaque agent externe traite les résultats selon ses propres réglages. L’écriture de fichiers nécessite une autorisation sur le dossier cible et, par défaut, votre confirmation à chaque fois.

[![Savalet sous Windows avec un exemple de réponse à côté du passage cité](../../apps/site/public/media/workbench.webp)](https://savalet.infinitescope.site/#ask)

## Installation et premiers pas

Téléchargez le programme d’installation adapté à votre ordinateur sur [GitHub Releases](https://github.com/InfiniteScope/Savalet/releases). Vérifiez le fichier à l’aide de `SHA256SUMS` de la même version. L’interface existe en anglais et en chinois simplifié. Pour suivre les étapes ci-dessous en anglais, choisissez **设置 → 外观与语言 → English**. Le site et la plupart des guides sont en chinois.

| Plateforme | Architecture | Installation |
| --- | --- | --- |
| [Windows](https://savalet.infinitescope.site/#windows) | x64 | Lancez le fichier EXE. Les [mises à jour intégrées](../windows-release.md) sont disponibles. |
| [macOS](https://savalet.infinitescope.site/#macos) | Apple Silicon, Intel | Ouvrez le DMG et faites glisser Savalet dans Applications. [Signature de la version bêta](../desktop-platforms.md#构建与分发) |
| [Ubuntu 24.04](https://savalet.infinitescope.site/#linux) | x64, ARM64 | Ouvrez le DEB avec le gestionnaire de logiciels du système. |

<details>
<summary>Confier l’installation et la connexion de Savalet à votre agent habituel (déplier pour copier la demande)</summary>

```text
Installe Savalet depuis https://github.com/InfiniteScope/Savalet ou utilise la version déjà installée. Conserve mes réglages, connecte Savalet au client que tu utilises et vérifie la connexion. Demande mon accord avant d’accéder à mes fichiers privés ou à mes identifiants.
```

Sauvegardez la configuration du client et ajoutez uniquement les entrées de Savalet. Après le redémarrage du client, consultez la liste des outils MCP pour vérifier la connexion sans ouvrir de documents privés. Pour une configuration manuelle, ouvrez **Settings → Interop**.

</details>

1. Dans **[Settings → Setup assistant](../setup-assistant.md)**, choisissez d’utiliser une API ou d’exécuter un modèle sur votre ordinateur. Si vous avez déjà une clé d’API, il suffit de tester et d’activer un modèle de conversation pour commencer. Vous pourrez configurer la vectorisation et le reclassement des résultats plus tard.
2. Dans le panneau de droite, choisissez **Knowledge → Add Folder** et attendez la fin de l’indexation. Retirer le dossier de la bibliothèque laisse les fichiers sur le disque.
3. Cliquez sur **Use** à côté du dossier, posez une question sur son contenu et ouvrez une référence pour vérifier la source. Vous pouvez aussi [connecter votre agent habituel](../../skills/savalet-context/SKILL.md).

## Exemple d’utilisation · Préparer une présentation technique

Vous disposez de quinze minutes pour traiter la question suivante lors d’une rencontre technique. **Un agent nous comprend-il mieux s’il se souvient de davantage de choses ?**

1. **Réunir les sources.** Dans Discover, cherchez des articles sur la mémoire des agents et enregistrez les passages utiles dans la bibliothèque. Vous pouvez aussi copier ces [notes de lecture](https://savalet.infinitescope.site/#library) dans un fichier Markdown placé dans un dossier indexé.
2. **Vérifier les chiffres.** Demandez à Savalet « Dans LongMemEval, quel taux de réussite GPT-4o a-t-il obtenu avec l’historique complet et avec les seules conversations pertinentes ? » Ouvrez la note citée et comparez les chiffres à ceux de la [figure 3(b) de l’article](https://arxiv.org/html/2410.10813v2#S3.F3).
3. **Rédiger le texte.** Connectez Codex dans **Settings → Interop** et autorisez-le à consulter vos notes et les préférences validées. Si vous aimez partir d’un problème concret, demandez-lui de suivre cette approche pour présenter les deux résultats.
4. **Créer les diapositives.** Enregistrez le texte définitif dans la bibliothèque. Un agent de présentation ayant accès aux mêmes documents peut en tirer un diaporama en respectant votre préférence pour une seule idée par diapositive.

Si, lors de la répétition, le propos est plus clair avec le graphique en ouverture, enregistrez dans **Profile** la préférence « Pour les présentations techniques, montrer les résultats avant de les expliquer ». Les autres agents autorisés pourront en tenir compte à l’avenir.

[Voir l’exemple complet, de la recherche documentaire à la répétition](https://savalet.infinitescope.site/#scenes)

| [Vérifier son profil et ses préférences](https://savalet.infinitescope.site/#memory) | [Prévisualiser la synthèse destinée à l’agent](https://savalet.infinitescope.site/#agents) |
| --- | --- |
| ![Profil en mode sombre](../../apps/site/public/media/profile-dark.webp) | ![Synthèse des seules préférences actives](../../apps/site/public/media/agent.webp) |

## Exécuter Savalet à partir du code source

Prévoyez Node.js 24, pnpm et Rust 1.89 ou une version ultérieure. Exécutez ces commandes à la racine du dépôt, puis ouvrez l’adresse affichée au démarrage.

```sh
pnpm install
cargo build -p savaletd
pnpm build:web
pnpm start
```

Pour lancer [l’application de bureau](../desktop-platforms.md), remplacez la dernière commande par `pnpm --filter @savalet/app-desktop dev`. Si vous utilisez surtout des agents externes, consultez le guide sur le [cœur autonome et le démarrage à la demande](../core.md).

Une fois l’espace de travail local lancé, utilisez [Work dans le terminal](../cli.md) avec `savalet tui` pour approuver chaque modification et reprendre une tâche. Les programmes de confiance peuvent lancer des tâches en lecture seule avec `savalet run`. Chaque [consultation externe](../agent-bridge.md) exige votre accord dans le terminal d’origine.

[Configuration et déploiement](../usage-and-deploy.md) · [Évaluation de la recherche](../../eval/README.md) · [Contribuer](../../CONTRIBUTING.md)

---

[Apache-2.0](../../LICENSE) · [Mentions relatives aux logiciels tiers](../../THIRD_PARTY_NOTICES.md) · Par [InfiniteScope](https://github.com/InfiniteScope) · [Blog](https://infinitescope.site/) · [Kzxia001@gmail.com](mailto:Kzxia001@gmail.com)
