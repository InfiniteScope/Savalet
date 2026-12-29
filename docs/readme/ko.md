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
<p align="center"><strong>내 컴퓨터에 자료와 작업 선호도를 저장하고 여러 AI 에이전트와 공유할 수 있는 개인용 지식 베이스입니다.</strong><br>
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

## 주요 기능

- **문서 검색과 질의응답**　기존 폴더의 Markdown, PDF, Office 문서를 색인합니다. 작업 공간을 지정해 질문하고 답변의 인용 표시를 눌러 원문을 확인할 수 있습니다.
- **선호도 관리**　작업 방식을 직접 기록하거나 대화에서 추출한 제안을 검토할 수 있습니다. 외부 에이전트의 로컬 대화 기록을 읽으려면 클라이언트별로 권한을 부여해야 합니다. 제안은 승인한 후에 적용됩니다.
- **[에이전트 연동](../agent-connections.md)**　MCP 또는 CLI로 Codex, OpenCode 등을 연결하고 선호도 조회나 지식 베이스 검색을 허용할 수 있습니다. 한 번만 공유할 때는 Markdown으로 요약을 내보낼 수 있습니다.
- **[자료 탐색과 번역](../discovery.md)**　arXiv, Hacker News, 기술 블로그에서 자료를 찾아 출처가 담긴 노트로 저장합니다. 로컬 언어 팩이나 설정한 모델로 제목과 초록을 중국어 간체로 번역할 수 있습니다.
- **데스크톱 도구**　Chat에서 질문하고 Work에서 파일 변경 사항을 미리 확인합니다. 플로팅 창과 터미널 같은 공식 플러그인은 개별적으로 설치하거나 비활성화하거나 삭제할 수 있습니다.
- **[코어 단독 실행](../core.md)**　자료 검색, 선호도 조회, 요약 내보내기에는 Rust 서비스인 `savaletd`만 실행해도 됩니다. 작업 화면은 필요할 때만 열고 사용하지 않으면 자동으로 닫도록 설정할 수 있습니다.

**데이터는 어디에 보관되나요?** 색인, 프로필, 대화 기록은 내 컴퓨터에 저장됩니다. 클라우드 모델이나 원격 문서 분석 서비스를 사용하면 처리에 필요한 내용이 해당 업체로 전송됩니다. 외부 에이전트는 자체 설정에 따라 검색 결과를 처리합니다. 파일을 쓰려면 대상 폴더에 대한 권한이 필요하며 기본적으로 매번 확인을 요청합니다.

[![Windows용 Savalet에서 예시 답변과 인용한 원문을 나란히 확인하는 화면](../../apps/site/public/media/workbench.webp)](https://savalet.infinitescope.site/#ask)

## 설치 및 시작하기

[GitHub Releases](https://github.com/InfiniteScope/Savalet/releases)에서 컴퓨터에 맞는 설치 파일을 받으세요. 같은 버전의 `SHA256SUMS`로 파일을 확인하세요. 앱은 중국어 간체와 영어를 지원합니다. 아래 설명은 **设置 → 外观与语言 → English** 에서 영어로 바꾼 화면을 기준으로 합니다. 공식 사이트와 연결된 문서는 대부분 중국어로 작성되어 있습니다.

| 운영체제 | 아키텍처 | 설치 방법 |
| --- | --- | --- |
| [Windows](https://savalet.infinitescope.site/#windows) | x64 | EXE 파일을 실행합니다. [앱 내 업데이트](../windows-release.md)를 지원합니다. |
| [macOS](https://savalet.infinitescope.site/#macos) | Apple Silicon, Intel | DMG를 열고 Savalet을 응용 프로그램 폴더로 드래그합니다. [베타 버전 서명 안내](../desktop-platforms.md#构建与分发) |
| [Ubuntu 24.04](https://savalet.infinitescope.site/#linux) | x64, ARM64 | 시스템의 소프트웨어 설치 프로그램으로 DEB를 엽니다. |

<details>
<summary>사용 중인 에이전트에 설치와 연결 요청하기 (펼쳐서 요청문 복사)</summary>

```text
https://github.com/InfiniteScope/Savalet 에서 Savalet을 설치해 주세요. 이미 설치돼 있다면 그대로 사용하고 기존 설정은 유지해 주세요. 지금 사용 중인 클라이언트에 Savalet을 연결하고 정상적으로 작동하는지 확인해 주세요. 개인 자료나 인증 키에 접근하기 전에는 제 동의를 받아 주세요.
```

클라이언트 설정을 백업한 뒤 Savalet 항목만 추가하세요. 클라이언트를 다시 시작하고 MCP 도구 목록을 확인하면 개인 파일을 열지 않고도 연결을 확인할 수 있습니다. 수동 설정 방법은 **Settings → Interop** 에서 확인하세요.

</details>

1. **[Settings → Setup assistant](../setup-assistant.md)** 에서 API를 사용할지 내 컴퓨터에서 모델을 실행할지 선택합니다. API 키가 있다면 대화 모델 하나만 테스트하고 활성화해도 바로 시작할 수 있습니다. 임베딩과 재순위화 모델은 나중에 설정해도 됩니다.
2. 오른쪽 **Knowledge → Add Folder** 에서 폴더를 추가하고 색인이 끝날 때까지 기다립니다. 목록에서 폴더를 제거해도 원본 파일은 그대로 남습니다.
3. 폴더 옆의 **Use** 를 선택하고 자료에 관한 질문을 해 보세요. 답변의 인용 표시를 눌러 원문을 확인하거나 [평소 쓰는 에이전트를 연결](../../skills/savalet-context/SKILL.md)할 수 있습니다.

## 활용 예시 · 기술 발표 준비하기

기술 모임에서 ‘에이전트가 더 많이 기억할수록 우리를 더 잘 이해할까?’라는 주제로 15분간 발표한다고 가정해 보겠습니다.

1. **자료 조사**　Discover에서 에이전트의 기억에 관한 논문을 찾아 필요한 내용을 저장합니다. [예시 노트](https://savalet.infinitescope.site/#library)를 Markdown 파일로 저장해 색인된 폴더에 넣어도 됩니다.
2. **수치 확인**　Savalet에 “LongMemEval에서 GPT-4o가 전체 대화를 읽었을 때와 관련 대화만 읽었을 때의 정답률은 각각 얼마였어?”라고 묻습니다. 인용된 노트를 열어 [논문의 그림 3(b)](https://arxiv.org/html/2410.10813v2#S3.F3)와 대조합니다.
3. **발표 원고 작성**　**Settings → Interop** 에서 Codex를 연결하고 노트와 승인한 선호도를 읽을 권한을 부여합니다. 평소처럼 실제 문제를 먼저 제시한 다음 두 결과를 비교하는 방식으로 초안을 작성해 달라고 요청합니다.
4. **슬라이드 제작**　완성된 원고를 지식 베이스에 저장합니다. 같은 자료에 접근할 수 있는 발표 자료 제작용 에이전트로 전환해 슬라이드 한 장에 한 가지 요점만 담는다는 선호도에 맞춰 슬라이드를 만듭니다.

리허설에서 비교 그래프를 먼저 보여 주니 설명이 더 잘 전달됐다면 **Profile** 에 ‘기술 발표에서는 실험 결과를 먼저 보여 주고 원리를 설명한다’고 기록하세요. 다음 발표를 준비할 때 다른 에이전트도 권한이 있으면 이 선호도를 참고할 수 있습니다.

[공식 사이트에서 자료 조사부터 리허설까지 살펴보기](https://savalet.infinitescope.site/#scenes)

| [프로필과 선호 사항 검토](https://savalet.infinitescope.site/#memory) | [에이전트에 전달할 요약 미리 보기](https://savalet.infinitescope.site/#agents) |
| --- | --- |
| ![다크 모드로 본 프로필](../../apps/site/public/media/profile-dark.webp) | ![현재 적용 중인 선호 사항만 담은 요약](../../apps/site/public/media/agent.webp) |

## 소스에서 실행하기

Node.js 24, pnpm, Rust 1.89 이상이 필요합니다. 저장소 루트에서 아래 명령을 실행하고 시작 로그에 표시되는 주소를 여세요.

```sh
pnpm install
cargo build -p savaletd
pnpm build:web
pnpm start
```

[데스크톱 앱](../desktop-platforms.md)을 실행하려면 마지막 명령을 `pnpm --filter @savalet/app-desktop dev` 로 바꾸세요. 외부 에이전트를 주로 쓴다면 [코어 단독 실행과 필요할 때만 작업 화면 열기](../core.md)를 참고하세요.

로컬 작업 화면을 실행한 상태에서 [터미널로 Work를 사용](../cli.md)할 수 있습니다. `savalet tui`로 변경 사항을 하나씩 승인하거나 작업을 재개하세요. 신뢰하는 프로그램은 `savalet run`으로 읽기 전용 작업을 요청할 수 있습니다. [외부 에이전트에 대한 문의](../agent-bridge.md)는 요청한 터미널에서 매번 직접 승인해야 합니다.

[로컬 설정 및 배포](../usage-and-deploy.md) · [검색 성능 평가](../../eval/README.md) · [기여 방법](../../CONTRIBUTING.md)

---

[Apache-2.0](../../LICENSE) · [제삼자 소프트웨어 고지](../../THIRD_PARTY_NOTICES.md) · 개발자 [InfiniteScope](https://github.com/InfiniteScope) · [블로그](https://infinitescope.site/) · [Kzxia001@gmail.com](mailto:Kzxia001@gmail.com)
