<h1 align="center">
  <img src="docs/images/icon.svg" alt="AgentCord" width="52" valign="middle" /> AgentCord
</h1>

<p align="center">
  <a href="https://github.com/feralshining/AgentCord"><img src="https://img.shields.io/github/stars/feralshining/AgentCord?style=flat&amp;label=%E2%98%85&amp;color=5865F2" alt="GitHub stars" /></a>
  <a href="https://github.com/feralshining/AgentCord/actions/workflows/ci.yml"><img src="https://github.com/feralshining/AgentCord/actions/workflows/ci.yml/badge.svg" alt="CI" /></a>
  <img src="https://img.shields.io/badge/license-MIT-5865F2?style=flat" alt="License: MIT" />
  <img src="https://img.shields.io/badge/macOS%20%7C%20Windows%20%7C%20Linux-4493F8?style=flat" alt="macOS, Windows, Linux" />
</p>

<p align="center">
  <sub><a href="README.md">English</a> · <strong>한국어</strong></sub>
</p>

<h2 align="center">내 에이전트들을 한 방에.</h2>

<p align="center">
  오픈소스. macOS, Windows, Linux에 설치된 내 Codex, Gemini, Claude를 그대로 연결합니다. 여러 모델을 나란히 비교하거나 서로의 답을 읽게 하고, 에디터나 폰에서 MCP로 원격 머신을 직접 제어할 수 있습니다.
</p>

<h3 align="center"><a href="#빠른-시작"><ins>데모 실행하기</ins></a> &nbsp;·&nbsp; <a href="#mcp"><ins>MCP로 연결하기 →</ins></a></h3>

<p align="center">
  <img src="docs/images/demo-arena.png" alt="Codex, Gemini, Claude 병렬 비교, 단톡 공유 활성화, 우측 실시간 쿼터 사이드바 화면" width="960" />
</p>

## 주요 기능

<table>
<tr>
<td width="46%" valign="middle">

### 병렬 모델 비교 &amp; 단톡 공유

한 채널에 모델 2~3개를 골라 동시에 답을 받아 비교합니다. 단톡 공유(`groupSync`)를 켜두면 다음 턴에 각 모델이 다른 모델의 직전 발언을 자동으로 읽고 이어가며, 끄면 독립 블라인드 비교가 됩니다.

</td>
<td width="54%">
  <img src="docs/images/demo-arena.png" alt="Codex, Gemini, Claude 병렬 비교 및 단톡 공유 화면" width="100%" />
</td>
</tr>
<tr>
<td width="46%" valign="middle">

### 실시간 사용량 &amp; 쿼터

사이드바에서 Codex, Gemini, Claude의 5시간·주간 잔여 한도와 리셋 카운트다운을 바로 확인합니다. 상세 모달에서는 오늘, 최근 7일, 전체 기간의 모델별 로컬 SQLite 토큰 통계를 보여줍니다.

</td>
<td width="54%">
  <img src="docs/images/demo-usage.png" alt="3사 계정 잔여 쿼터 및 기간별 로컬 토큰 통계 모달" width="100%" />
</td>
</tr>
<tr>
<td width="46%" valign="middle">

### 컨텍스트 핸드오프

대화가 길어지거나 다른 머신·모델로 넘겨야 할 때 `/handoff`를 실행하면 읽기 전용 요약(또는 토큰 0 로컬 요약)을 생성해 새 채널이나 기존 세션의 다음 턴에 한 번만 깔끔하게 주입합니다.

</td>
<td width="54%">
  <img src="docs/images/demo-handoff.png" alt="99% 압축된 컨텍스트 핸드오프 카드 화면" width="100%" />
</td>
</tr>
<tr>
<td width="46%" valign="middle">

### MCP &amp; 원격 머신

Claude Desktop, Claude Code, Codex CLI, Cursor, Antigravity, Mixdog에서 stdio MCP로 바로 연결합니다. 의존성이 없는 단일 파일 `remote-node.mjs`를 Windows, Linux, macOS에 올려 LAN이나 Tailscale로 원격 실행합니다.

</td>
<td width="54%">
  <img src="docs/images/demo-mcp.png" alt="MCP 클라이언트 원클릭 설정 및 원격 노드 연결 모달" width="100%" />
</td>
</tr>
</table>

**그 외 포함된 기능:**

- **자율 핑퐁 (`/relay`)**: 2개 이상 모델이 합의하거나 지정 턴에 도달할 때까지 서로의 답변을 넘겨받으며 토론합니다.
- **자율 완료 루프 (`/goal` · 오토 GOAL)**: 미완료 체크리스트, 무행동 조기 회피, `--verify "<명령>"` 셸 검증, 독립 읽기 전용 Critic 4단계 게이트를 통과해야 종료됩니다.
- **실시간 개입 &amp; 대기열**: 실행 중인 턴에 중간 지시를 넣거나(`turn/steer`), 후속 메시지를 FIFO 대기열로 쌓아 순차 실행합니다.
- **원격 미디어 &amp; 파일 다운로드**: Windows·Linux 원격 노드의 스크린샷을 채팅창에서 바로 보고, 빌드 산출물을 원클릭으로 내려받습니다.
- **읽기 환경**: Markdown `h1`–`h6`, 표, 접기 가능한 코드 블록, 자동 목차 집중 읽기 모달, 스트리밍 중 스크롤 고정.
- **가벼운 구성**: Node.js 22 ESM, 내장 `node:sqlite`(WAL), 바닐라 HTML/CSS/JS, 런타임 의존성 2개(`@modelcontextprotocol/sdk`, `ws`). 작은 Linux 서버에 24/7 띄우고 폰·PC 브라우저로 접속합니다.

---

## 지원 프로바이더 &amp; MCP 클라이언트

로그인된 CLI에서 `codex`(`model/list`, 숨김 모델 포함)와 `agy models`를 동적으로 읽어와 계정에서 활성화된 모델을 그대로 사용합니다.

<p>
  <kbd><img src="src/ui/icons/openai.svg" alt="OpenAI Codex" width="14" valign="middle" /> OpenAI Codex</kbd> &nbsp;
  <kbd><img src="src/ui/icons/gemini-color.svg" alt="Gemini" width="14" valign="middle" /> Google Gemini (agy)</kbd> &nbsp;
  <kbd><img src="src/ui/icons/claude-color.svg" alt="Claude" width="14" valign="middle" /> Anthropic Claude (agy)</kbd> &nbsp;
  <kbd>Claude Desktop</kbd> &nbsp;
  <kbd>Claude Code</kbd> &nbsp;
  <kbd>Codex CLI</kbd> &nbsp;
  <kbd>Cursor</kbd> &nbsp;
  <kbd>Antigravity</kbd> &nbsp;
  <kbd>Mixdog</kbd>
</p>

---

## 빠른 시작

**Node.js >= 22** (내장 `node:sqlite`)가 필요합니다.

### 데모 먼저 띄워보기 (API 키·CLI 불필요)

```bash
git clone https://github.com/feralshining/AgentCord.git
cd AgentCord
npm install
npm run demo
```

브라우저에서 `http://127.0.0.1:4879/`를 엽니다. Mock Codex, Gemini, Claude와 임시 디렉터리 DB로 동작하며 종료 시 자동 정리됩니다.

### 로컬 CLI로 실행하기

```bash
npm start          # http://127.0.0.1:4870 기동 (현재 OS 자동 감지)
npm run status     # 온라인 노드 및 라이브 모델 수 확인
npm stop
```

---

## MCP

표준 stdio로 6개 MCP 도구(`cord_send`, `cord_read`, `cord_steer`, `cord_approve`, `cord_nodes`, `cord_handoff`)를 노출하며, 로컬 허브가 꺼져 있으면 자동으로 띄워 연결합니다.

클론 없이 데모 MCP부터 붙여보려면:

```json
{
  "mcpServers": {
    "agent-cord-demo": {
      "command": "npx",
      "args": ["-y", "github:feralshining/AgentCord", "--demo", "--client=claude"]
    }
  }
}
```

로컬 허브 연결용 스니펫 출력:

```bash
npm run mcp:config          # 로컬 실허브용
npm run mcp:config -- --demo
```

---

## 원격 머신 연결

1. 메인 PC나 24/7 Linux 서버에서 `npm start`로 허브를 켭니다.
2. 웹 UI 설정 모달(`🌐` / `⚙️`)에서 Windows PowerShell 또는 Linux/macOS Bash 실행 명령을 복사합니다.
3. 원격 PC에서 실행합니다 — `remote/remote-node.mjs`는 별도 npm 설치가 필요 없고, `remote/supervisor.mjs`로 자동 재시작을 지원합니다.
4. **노드 설정**에서 원격 PC의 LAN 또는 Tailscale IP를 입력하고 활성화 후 저장합니다.

---

## 구조

```mermaid
flowchart LR
  UI["웹 UI (데스크톱 / 모바일)"] <-->|HTTP / WS| Hub["Hub (src/hub.mjs · HubEngine · node:sqlite WAL)"]
  MCP["MCP 클라이언트"] <-->|stdio| Bridge["src/mcp-stdio.mjs"]
  Bridge <-->|HTTP + Bearer| Hub
  Hub <-->|stdio JSON-RPC / stream-json| Local["로컬 노드 (Codex + AGY)"]
  Hub <-->|WebSocket + Token| Remote["원격 노드 (remote-node.mjs)"]
```

---

## 개발 및 테스트

```bash
npm test
```

31개 테스트 전부 Mock 프로바이더(`test/mock-codex.mjs`, `test/mock-agy.mjs`)를 사용해 오프라인에서 실행됩니다.

## 라이선스

[MIT License](LICENSE)를 따릅니다.

<sub>OpenAI, ChatGPT, Codex, Google, Gemini, Antigravity, Anthropic, Claude 명칭 및 <code>src/ui/icons/</code>의 브랜드 SVG 아이콘 상표권은 각 권리자에게 있습니다. AgentCord는 독립 오픈소스 프로젝트이며 해당 기업들과 제휴 관계가 아닙니다.</sub>
