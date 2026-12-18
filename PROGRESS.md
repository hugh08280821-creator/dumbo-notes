# 진행 상황 (2026-12-17 중단)

## 현재 단계: M0 펜 감 테스트 — 코드 작성 중, 아직 실행·배포 안 함

### 완료
- SPEC.md 설계서 (질문 7라운드 답변 반영)
- app/ : Vite + TypeScript 프로젝트, pdfjs-dist(legacy 빌드) + perfect-freehand 설치
- app/src/main.ts : PDF 렌더(보이는 페이지만), 펜슬 필기(필압, coalesced/predicted 이벤트),
  형광펜, 획 지우개, 실행취소/다시실행, 핀치·Ctrl+휠 줌, 손가락 필기 토글,
  IndexedDB 자동 저장, 정규화 좌표 상태표시, JSON 내보내기
- app/src/ink.ts, store.ts, icons.ts, style.css, index.html, manifest.webmanifest

### 다음에 할 일
1. app/public/sample.pdf 만들기 (Edge headless로 한국어 샘플 강의 3쪽 인쇄)
2. 아이콘 PNG (icon-180/192/512) 만들기
3. `npm run dev` 로 노트북 브라우저에서 확인, 오류 수정
4. GitHub 저장소 `dumbo-notes`(공개) 만들고 Actions로 Pages 배포 (사용자 승인 받음)
5. 아이패드에서 펜 감 테스트 → 계속 갈지 판단 후 M1

### 메모
- 앱 표시 이름은 manifest/index.html에서 언제든 변경 가능. 저장소 이름(URL)은 바꾸지 않는 게 안전
  (홈 화면 앱은 URL별로 저장소가 분리돼서, URL이 바뀌면 아이패드 필기가 새 앱에서 안 보임)
- 노트북 데이터 폴더는 나중에 저장소 밖에 둘 것 (공개 저장소에 필기·PDF가 올라가지 않게)
