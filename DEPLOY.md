# 배포 가이드

이 폴더를 인터넷 웹사이트로 만드는 방법입니다. 명령어를 쓸 줄 몰라도 됩니다.

완성되면 `https://<내계정>.github.io/krw-rates/` 같은 주소가 생기고, 링크를
아는 사람은 누구나 PC·모바일에서 볼 수 있습니다. 무료입니다.

---

## 먼저 알아둘 것 두 가지

**사이트는 공개됩니다.** GitHub Pages는 무료 계정에서 저장소를 비공개로 해도
사이트 자체는 공개입니다. 데이터 공개는 확인하셨으니 그대로 진행하면 됩니다.

**데이터는 매번 자동으로 가공됩니다.** `data/master.csv`가 원본이고, 화면이
쓰는 바이너리 파일은 업로드할 때마다 GitHub이 알아서 만듭니다. 그래서 올릴
파일이 14개뿐입니다.

---

## A 경로 — GitHub Desktop (권장)

앱 하나만 깔면 되고, 매주 데이터 갱신이 클릭 두 번으로 끝납니다.

### 1. GitHub 계정 만들기

<https://github.com/signup> 에서 가입합니다. 이메일 인증까지 끝내세요.

### 2. GitHub Desktop 설치

<https://desktop.github.com> 에서 내려받아 설치하고, 1번에서 만든 계정으로
로그인합니다. (`File → Options → Accounts → Sign in`)

### 3. 압축 풀기

받으신 zip을 풀면 `repo` 폴더가 나옵니다. 원하는 이름으로 바꿔도 됩니다
(예: `krw-rates`). 바탕화면이나 문서 폴더 등 기억하기 쉬운 곳에 두세요.

### 4. 폴더를 GitHub Desktop에 등록

`File → Add local repository` → 3번 폴더 선택 → `Add repository`.

왼쪽에 커밋 목록이 보이면 정상입니다. "This directory does not appear to be a
Git repository"가 뜨면 압축이 덜 풀린 것이니 다시 풀어보세요.

### 5. GitHub에 올리기

오른쪽 위 `Publish repository` 버튼을 누릅니다.

- **Name**: `krw-rates` (주소에 들어갑니다)
- **Keep this code private**: **체크를 해제**합니다

`Publish repository`를 누르면 올라갑니다. 15MB쯤 되니 1~2분 걸립니다.

### 6. Pages 켜기

브라우저에서 `https://github.com/<내계정>/krw-rates` 로 갑니다.

1. 위쪽 **Actions** 탭 → 초록 체크가 뜰 때까지 기다립니다 (2~3분)
2. 체크가 뜨면 **Settings** → 왼쪽 메뉴 **Pages**
3. **Source**가 **GitHub Actions**로 되어 있는지 확인합니다. 아니면 바꿔주세요.
4. 같은 화면 위쪽에 사이트 주소가 뜹니다

Actions에 빨간 X가 떴다면 아래 "문제가 생기면"을 보세요.

### 7. 끝

주소를 팀원에게 보내면 됩니다. 휴대폰에서도 열립니다.

---

## B 경로 — 브라우저만으로 (설치 없음)

앱을 깔기 싫으면 이 방법도 됩니다. 대신 매주 갱신이 조금 번거롭습니다.

### 1~2. 계정 만들고 저장소 만들기

가입 후 <https://github.com/new> 에서

- **Repository name**: `krw-rates`
- **Public** 선택
- 나머지는 그대로 두고 `Create repository`

### 3. 파일 올리기

만들어진 화면에서 **uploading an existing file** 링크를 누릅니다.

zip을 푼 `repo` 폴더를 열고, **폴더 안의 내용물 전체**를 브라우저 창에
끌어다 놓습니다. (`repo` 폴더 자체가 아니라 그 안의 것들입니다.)

아래 `Commit changes`를 누릅니다. 15MB라 조금 걸립니다.

### 4. 숨김 파일 확인 — 여기서 많이 막힙니다

윈도우·맥 모두 점(`.`)으로 시작하는 폴더를 기본으로 숨깁니다. 그래서
`.github` 폴더가 빠진 채 올라가는 일이 흔한데, 이게 빠지면 **사이트가 아예
안 만들어집니다.**

저장소 첫 화면에 `.github` 폴더가 보이는지 확인하세요.

**안 보이면** 직접 만들면 됩니다:

1. `Add file` → `Create new file`
2. 파일 이름 칸에 정확히 이렇게 칩니다: `.github/workflows/pages.yml`
   (슬래시를 치면 폴더가 자동으로 만들어집니다)
3. 아래 큰 칸에 이 폴더의 `.github/workflows/pages.yml` 내용을 그대로
   복사해 붙입니다 (메모장으로 열면 됩니다)
4. `Commit changes`

같은 방법으로 `site/.nojekyll`도 없으면 만들어 주세요. 내용은 비워두면
됩니다.

### 5. Pages 켜기

A 경로의 6번과 같습니다.

---

## 매주 데이터 갱신하기

인포맥스에서 새로 뽑은 엑셀을 반영하는 방법입니다.

**준비**: 파이썬이 필요합니다. <https://python.org/downloads> 에서 설치할 때
**"Add Python to PATH"에 체크**하세요. 설치 후 한 번만:

```
pip install openpyxl
```

**매주 할 일**:

1. 인포맥스에서 종료일을 오늘로 두고 다시 뽑습니다. 최근 2주치만 뽑아도
   됩니다 — 겹치는 날짜는 알아서 처리됩니다.
2. 폴더에서 명령 프롬프트를 열고:
   ```
   python scripts/build.py ingest 새파일1.xlsx 새파일2.xlsx
   ```
3. GitHub Desktop에 `data/master.csv`가 바뀐 것으로 뜹니다. 아래 칸에 아무
   설명이나 쓰고 `Commit to main` → `Push origin`.
4. 2~3분 뒤 사이트에 반영됩니다.

B 경로로 하셨다면 3번 대신, 저장소에서 `data/master.csv`를 열고 연필 아이콘
옆 `Upload files`로 같은 이름의 새 파일을 덮어쓰면 됩니다.

**파이썬을 깔기 싫다면**: 엑셀 파일을 그대로 보내주시면 `master.csv`를 만들어
드립니다. 그 파일만 교체해서 올리면 됩니다.

---

## 문제가 생기면

**Actions에 빨간 X가 떴다**

Actions 탭 → 빨간 줄 클릭 → 실패한 단계를 펼치면 이유가 나옵니다. 흔한 것:

- `Get Pages site failed` — Settings → Pages → Source를 **GitHub Actions**로
  바꾸고, Actions 탭에서 `Re-run all jobs`를 누르세요.
- `No such file or directory: 'data/master.csv'` — 업로드할 때 `data` 폴더가
  빠졌습니다. 다시 올리세요.
- `panel.bin is empty` — `master.csv`가 손상됐습니다. 받으신 zip의 원본으로
  되돌리세요.

**주소로 갔는데 404가 뜬다**

첫 배포 후 몇 분 걸립니다. Actions의 `deploy` 작업까지 초록불인지 확인하고,
Settings → Pages에 뜬 주소가 맞는지 보세요. 끝의 `/`까지 포함해야 할 때가
있습니다.

**화면은 뜨는데 그래프가 비어 있다**

브라우저에서 `F12` → `Console` 탭에 빨간 글씨가 있는지 보세요. `panel.bin`
404라면 `pack` 단계가 실패한 것이니 Actions 로그를 확인하세요.

**올린 뒤 아무 일도 안 일어난다**

워크플로는 `data/`, `site/`, `scripts/` 안이 바뀔 때만 돕니다. 수동으로
돌리려면 Actions 탭 → 왼쪽에서 `Build and deploy to Pages` → 오른쪽
`Run workflow`.

---

## 나중에 비공개로 돌리고 싶다면

GitHub Pages는 무료 플랜에서 비공개 사이트를 만들 수 없습니다. 방법은
두 가지입니다.

- GitHub Enterprise Cloud로 올리면 조직 구성원만 보게 할 수 있습니다.
- `site/` 폴더는 서버가 필요 없는 정적 파일이라, 사내 웹서버나 공유
  드라이브에 그대로 올려도 동작합니다. 이때는 `python scripts/build.py pack`을
  먼저 돌려서 `panel.bin`을 만들어 주세요.
