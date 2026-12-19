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

`<데이터 폴더>\<학기>\<과목>\필기\<강의>.pdf` 가 서재의 학기 › 과목 › 강의예요.

- `필기` 폴더에 PDF를 넣으면 다음 동기화 때 아이패드 서재에 들어가요. 과목 폴더의 다른 파일은 건드리지 않아요.
- 동기화하면 PDF 옆에 `<강의>.dumbo.json`(필기 데이터)과 `<강의> (필기).pdf`(필기를 입힌 PDF)가 생겨요.
- 아이패드에서 이름을 바꾸거나 다른 과목으로 옮기면 파일과 폴더도 따라가요.
- 아이패드에서 강의를 지워도 노트북 파일은 남아요.

데이터 폴더 바꾸기(기존 파일도 옮김). 켜져 있는 서버를 먼저 끄고(작업 관리자에서 `node.exe` 중 명령줄이 `main.ts`인 것), 바꾼 뒤 `start-hidden.vbs`로 다시 켜요:

```powershell
node main.ts --root "C:\Users\<사용자>\Desktop"
```

설정·인증서·기록은 `~/.dumbo-notes` 에 있어요. 저장소에는 절대 들어가지 않아요.
