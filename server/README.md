# Dumbo Notes 노트북 서버

아이패드·아이폰 앱과 집 와이파이로 동기화하는 노트북용 서버예요. Node 24 이상.

| 주소 | 용도 |
|---|---|
| `http://localhost:8764` | 상태, 연결 코드, 노트북에서 필기 보기(보기 전용) |
| `http://<노트북 IP>:8764` | 아이패드 Safari에서 인증서 받기 |
| `https://<노트북 IP>:8765` | 앱의 동기화 주소 |

## 처음 설치

```powershell
npm install
powershell -ExecutionPolicy Bypass -File .\install-autostart.ps1   # 로그인할 때 자동 시작 + 지금 켜기
```

자동 시작 해제: `uninstall-autostart.ps1`. 로그: `~/.dumbo-notes/server.log`.

## 폴더

`<데이터 폴더>\<학기>\<과목>\<N주차>\<강의>.pdf` 가 서재의 학기 › 과목 › 강의예요. 과목 폴더는 study-os 과목 폴더와 같은 모양이에요
(하위 폴더 = 주차, `study-app\`은 건너뜀).

- 주차 폴더에 넣은 **강의 슬라이드**(가로형 PDF, study-os와 같은 기준)는 다음 동기화 때 아이패드 서재에 들어가요.
- 과제·기출 같은 다른 PDF는 `http://localhost:8764`의 「아이패드로 안 보낸 PDF」에서 「아이패드로 보내기」를 누른 것만 가요.
- 동기화하면 PDF 옆에 `<강의> (필기).pdf`(필기를 입힌 PDF, study-os가 그 주 필기로 읽음)가, 숨김 폴더 `.dumbo\`에 `<강의>.dumbo.json`(필기 데이터)이 생겨요.
- 주차는 아이패드 서재에서 정해요(강의 ⋯ → 주차 바꾸기). 안 정하면 가져온 날짜와 학기 개강일(학기 ⋯ → 개강일, 기본은 3월·9월 첫 주)로 계산해요.
- 예전 모양(`<과목>\필기\`)에 있던 강의는 다음 동기화 때 주차 폴더로 옮겨져요.
- 아이패드에서 이름을 바꾸거나 다른 과목으로 옮기면 파일과 폴더도 따라가요.
- 아이패드에서 강의를 지워도 노트북 파일은 남아요.

데이터 폴더 바꾸기(기존 파일도 옮김). 켜져 있는 서버를 먼저 끄고(작업 관리자에서 `node.exe` 중 명령줄이 `main.ts`인 것), 바꾼 뒤 `start-hidden.vbs`로 다시 켜요:

```powershell
node main.ts --root "C:\Users\<사용자>\Desktop"
```

설정·인증서·기록은 `~/.dumbo-notes` 에 있어요. 저장소에는 절대 들어가지 않아요.

## 질문 답 (M3)

아이패드에서 올가미로 「질문」 표시를 하면, 동기화 때 노트북이 Claude로 답을 만들어 질문 자리에 답 카드로 붙여요.
카드에서 이어서 묻기 · 다시 답하기 · 필기로 붙이기(글 상자로) · 해결됨을 할 수 있어요.

- **저절로**: 동기화로 새 질문이 오면 서버가 Claude Code를 몰래 실행(`claude -p`)해서 하나씩 답해요. 쪽 그림(필기 포함)과 강의 PDF 글자,
  같은 주차 폴더 자료, study-os 단원을 보고 답해요. 처음 한 번 로그인이 필요해요 (PowerShell, 이 폴더에서):
  `node qa-cli.ts login` → 브라우저에서 로그인. 답을 만드는 동안 앱을 켜 두면 30초마다 답을 가져와요.
- **직접**: 노트북 Claude Code에서 "질문 답해줘" (사용자 스킬 `dumbo-notes`) — `node qa-cli.ts list`로 기다리는 질문과 그림 파일을 보고
  `node qa-cli.ts answer <askId> <답.md>`로 저장.
- 답은 `~/.dumbo-notes/answers/<PDF 지문>.json`, 작업 파일은 `~/.dumbo-notes/qa-work/`. 질문 자체(메모·이어서 묻기·해결됨)는 필기 데이터에 있어요.
- 상태는 `http://localhost:8764`의 「질문 답」.

## 학습앱 (study-os)

study-os(기본 `바탕화면\3-2\study-os`, 다르면 `~/.dumbo-notes/config.json`의 `studyOs`)가 빌드한 과목 앱(`dist/<과목 id>`)을
아이패드가 동기화할 때 받아 두고 Dumbo 안에서 열어요. 강의 내용이라 GitHub에는 올라가지 않고 노트북 ↔ 아이패드로만 오가요.

- 과목 폴더 안에 `study-app/`이 있는 과목(registry.yaml)은 그 과목에, study-os 안에 있는 과목은 학기 「3-2」 같은 새 학기로 서재에 생겨요.
- 서재 과목 머리의 「학습앱」, 또는 필기 화면의 책 버튼 → 그 강의 주차의 단원(ingest.py `--done "<주차>" --unit <UID>`로 기록된 것).
- 학습 기록은 동기화 때 `~/.dumbo-notes/study/<과목 id>.json`과 합쳐요.
- 「Claude에게 질문」·채점은 집 와이파이에서 노트북의 Claude Code로 답해요(질문 답과 같은 로그인).

## 학습자료 만들기

아이패드 서재의 주차 줄(또는 필기 화면 책 버튼)에서 「학습자료 만들기」를 누르면, 이 노트북이 그 과목 폴더에서 Claude Code를 돌려
study-os의 "이번주 반영해줘"를 해요(학습앱이 없는 과목은 먼저 만들어요). 주차 폴더의 `(필기).pdf`가 필기 자료로 들어가요.

- Claude Code 기본 모델, `--permission-mode auto`(노트북에서 직접 할 때와 같은 자동 모드). 한 번에 하나씩, 15~40분쯤.
- 기록과 Claude 출력: `~/.dumbo-notes/make/` (`jobs.json`, `<작업 id>/stream.jsonl`).
- 끝나면 아이패드가 집 와이파이에서 새 학습앱을 받고, 주차 줄에서 보고를 볼 수 있어요.

