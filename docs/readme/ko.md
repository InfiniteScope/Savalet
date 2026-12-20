<p align="center">
  <a href="../../README.md">简体中文</a> ·
  <a href="en.md">English</a> ·
  <a href="zh-Hant.md">繁體中文</a> ·
  <a href="ja.md">日本語</a> ·
  <strong>한국어</strong> ·
  <a href="es.md">Español</a> ·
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
<p align="center"><strong>내 자료와 작업 습관을 컴퓨터에 보관해 두면 AI 에이전트를 바꿔도 하던 일을 이어 갈 수 있습니다.</strong><br>
Savalet은 프랑스어로 지식을 뜻하는 <em>savoir</em>와 곁에서 시중을 드는 사람을 뜻하는 <em>valet</em>을 합친 이름입니다. 중국어 이름인 知侍는 ‘지식’을 뜻하는 知识와 발음이 같습니다.</p>
<p align="center">
  <a href="../../LICENSE"><img alt="Apache-2.0 라이선스" src="../../assets/brand/badges/license.svg"></a>
  <a href="../core.md"><img alt="Rust 코어" src="../../assets/brand/badges/core.svg"></a>
  <a href="../../apps/desktop/README.md"><img alt="Tauri 2 데스크톱 앱" src="../../assets/brand/badges/desktop.svg"></a>
  <a href="../../skills/savalet-context/SKILL.md"><img alt="MCP와 CLI를 통한 에이전트 연동" src="../../assets/brand/badges/agents.svg"></a>
</p>
<p align="center">
  <a href="https://savalet.infinitescope.site/">공식 사이트</a> ·
  <a href="https://savalet.infinitescope.site/#beta">다운로드</a> ·
  <a href="https://savalet.infinitescope.site/#guide">사용 안내</a> ·
  <a href="https://savalet.infinitescope.site/#faq">자주 묻는 질문</a> ·
  <a href="../README.md">개발 문서</a>
</p>

## 다음 달에 기술 모임에서 발표를 합니다

대규모 언어 모델을 주제로 한 모임에서 15분 동안 발표해 달라는 제안을 받았습니다. 마침 요즘 AI 에이전트가 대화를 어떻게 기억하는지 살펴보고 있던 참이었어요. Codex와 함께 발표 제목을 정했습니다.

**에이전트는 더 많이 기억할수록 나를 더 잘 이해할까?**

Savalet에 연결한 Codex는 제가 모아 둔 논문과 연구 노트를 찾아볼 수 있습니다. 제가 발표할 때 실제로 겪은 문제부터 꺼내고, 실험 과정과 결과를 어떻게 해석했는지에 시간을 많이 쓰는 것도 알고 있습니다.

Discover에서 자료를 더 찾았습니다. 오프라인 번역으로 영어 초록을 훑어보고, 찬찬히 읽어 볼 논문과 기술 블로그 글은 지식 베이스에 저장했어요. 그중 [LongMemEval의 한 실험](https://arxiv.org/html/2410.10813v2#S3.F3)이 눈에 띄었습니다. 모델에 대화 기록 전체를 보여 줬을 때보다 질문과 관련된 대화만 골라 보여 줬을 때 정답률이 더 높았습니다.

Codex와 발표 원고를 쓴 다음 인용한 자료를 열어 수치를 확인했습니다. 슬라이드는 평소 쓰던 다른 에이전트와 만들었어요. 이 에이전트도 Savalet을 통해 제가 공유한 최종 원고와 노트를 읽을 수 있었습니다. 그래프는 크게, 글은 짧게, 한 장에는 한 가지 이야기만 담는 걸 좋아한다는 것도요.

리허설 때 동료가 말했습니다. “이 그래프를 보니까 처음에 왜 그 질문을 했는지 알겠어.” 그래서 그래프를 발표 앞부분으로 옮겼습니다. 발표를 마친 뒤에는 Savalet에 새 선호 사항을 하나 등록했습니다.

> 기술 발표에서는 실험 결과를 먼저 보여 주고, 왜 그런 결과가 나왔는지 설명한다.

다음 발표를 준비할 때는 다른 에이전트와 작업하더라도 이 방식을 그대로 쓸 수 있습니다.

[![Windows 작업 화면에서 연구 노트와 발표 원고의 실험 수치를 대조하는 모습](../../apps/site/public/media/workbench.webp)](https://savalet.infinitescope.site/#ask)

*예시 자료와 대화를 사용한 실제 Windows 화면입니다. [발표 준비 과정 살펴보기](https://savalet.infinitescope.site/#scenes)*

## 같은 자료를 여러 곳에서 활용하기

- **필요한 기능만 실행합니다.** 노트 검색, 선호 사항 조회, 요약 작성은 Rust 프로세스 하나로 처리합니다. 필요할 때만 실행하도록 설정하면 대화를 시작할 때 작업 화면이 열리고, 한동안 사용하지 않으면 자동으로 종료됩니다.
- **기존 폴더를 그대로 씁니다.** Markdown, PDF, Office 문서 등을 원래 위치에서 색인하고 작업 공간별로 검색 범위를 정합니다. 지식 베이스에서 폴더를 빼도 원본 파일은 남습니다.
- **무엇을 기억할지 직접 정합니다.** Savalet은 일상적인 대화와 반복해서 요청한 수정 사항을 바탕으로 선호 사항을 제안합니다. 상황별로 검토하거나 수정하고 삭제할 수 있습니다. 외부 에이전트의 제안은 먼저 초안으로 저장됩니다.
- **공유할 범위를 고릅니다.** **Settings → Interop** 에서 OpenCode, Codex CLI 등을 연결합니다. 선호 사항만 공유하거나 지식 베이스 검색도 허용할 수 있습니다. 한 번만 협업한다면 전달할 내용을 미리 보고 Markdown으로 내보내세요.
- **새 자료를 찾습니다.** [Discover](../discovery.md)에서 arXiv, Hacker News, 기술 블로그의 새 글을 확인하세요. 영어 제목과 초록을 기기에서 중국어 간체로 번역하고, 고른 글을 출처가 담긴 노트로 정리할 수 있습니다.
- **도구를 골라 씁니다.** Chat에서 질문하고 Work에서 파일에 반영할 변경 사항을 검토하세요. 데스크톱 플로팅 창과 터미널 등 공식 플러그인은 각각 설치하거나 끄거나 삭제할 수 있습니다.

| [프로필과 선호 사항 검토](https://savalet.infinitescope.site/#memory) | [에이전트에 전달할 요약 미리 보기](https://savalet.infinitescope.site/#agents) |
| --- | --- |
| ![다크 모드로 본 프로필](../../apps/site/public/media/profile-dark.webp) | ![현재 적용 중인 선호 사항만 담은 요약](../../apps/site/public/media/agent.webp) |

**데이터는 어디에 보관되나요?** 색인, 프로필, 대화 기록은 내 컴퓨터에 저장됩니다. 클라우드 모델이나 원격 문서 분석 서비스를 사용하면 처리에 필요한 내용이 해당 업체로 전송됩니다. 외부 에이전트는 자체 설정에 따라 검색 결과를 처리합니다. 파일을 쓰려면 대상 폴더에 대한 권한이 필요하며 기본적으로 매번 확인을 요청합니다.

## 설치하고 첫 질문 해 보기

기기를 직접 조작할 수 있는 에이전트를 사용한다면 아래 요청을 복사해 보내세요.

```text
https://github.com/InfiniteScope/Savalet 에서 Savalet을 설치해 주세요. 이미 설치돼 있다면 그대로 사용하고 기존 설정은 유지해 주세요. 지금 사용 중인 클라이언트에 Savalet을 연결하고 정상적으로 작동하는지 확인해 주세요. 개인 자료나 인증 키에 접근하기 전에는 제 동의를 받아 주세요.
```

[GitHub Releases](https://github.com/InfiniteScope/Savalet/releases)에서 컴퓨터에 맞는 설치 파일을 받으세요. 앱은 중국어 간체와 영어를 지원합니다. 아래 설명은 **设置 → 外观与语言 → English** 에서 영어로 바꾼 화면을 기준으로 합니다. 공식 사이트와 연결된 문서는 대부분 중국어로 작성되어 있습니다.

| 운영체제 | 아키텍처 | 설치 방법 |
| --- | --- | --- |
| [Windows](https://savalet.infinitescope.site/#windows) | x64 | EXE 파일을 실행합니다. 정식 버전은 [앱 내 업데이트](../windows-release.md)를 지원합니다. |
| [macOS](https://savalet.infinitescope.site/#macos) | Apple Silicon, Intel | DMG를 열고 Savalet을 응용 프로그램 폴더로 드래그합니다. [베타 버전 서명 안내](../desktop-platforms.md#构建与分发) |
| [Ubuntu 24.04](https://savalet.infinitescope.site/#linux) | x64, ARM64 | 시스템의 소프트웨어 설치 프로그램으로 DEB를 엽니다. |

1. **Settings → Models & RAG** 에서 로컬 또는 클라우드 대화 모델을 선택하고 연결을 테스트한 뒤 활성화합니다. 임베딩과 재순위화 모델은 나중에 설정해도 됩니다.
2. 오른쪽 **Knowledge → Add Folder** 에서 폴더를 추가하고 색인이 끝날 때까지 기다립니다. 자료가 없다면 [예시 노트](https://savalet.infinitescope.site/#library)를 복사해 Markdown 파일로 저장하고 그 폴더를 추가하세요.
3. 폴더 옆에서 **Use** 를 선택합니다. 예시 노트를 넣었다면 “LongMemEval 실험에서 GPT-4o의 정답률이 더 높았던 조건은 뭐야? 출처도 알려 줘.”라고 물어보세요. 인용 표시를 눌러 원문을 확인하거나 [평소 쓰는 에이전트를 연결](../../skills/savalet-context/SKILL.md)해 보세요.

## 소스에서 실행하기

Node.js 24, pnpm, Rust 1.89 이상이 필요합니다. 저장소 루트에서 아래 명령을 실행하고 시작 로그에 표시되는 주소를 여세요.

```sh
pnpm install
cargo build -p savaletd
pnpm build:web
pnpm start
```

[데스크톱 앱](../desktop-platforms.md)을 실행하려면 마지막 명령을 `pnpm --filter @savalet/app-desktop dev` 로 바꾸세요. 외부 에이전트를 주로 쓴다면 [코어 단독 실행과 필요할 때만 작업 화면 열기](../core.md)를 참고하세요.

[로컬 설정 및 배포](../usage-and-deploy.md) · [검색 성능 평가](../../eval/README.md) · [기여 방법](../../CONTRIBUTING.md)

---

[Apache-2.0](../../LICENSE) · [제삼자 소프트웨어 고지](../../THIRD_PARTY_NOTICES.md) · 개발자 [InfiniteScope](https://github.com/InfiniteScope) · [블로그](https://infinitescope.site/) · [Kzxia001@gmail.com](mailto:Kzxia001@gmail.com)
