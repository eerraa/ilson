# 소스에서 일손 빌드하기

[English](build.md) | **한국어**

[일손](../README.ko.md) · [설치하기](start.ko.md) · [권한](access.ko.md) · [에이전트](agent.ko.md) · [서버 운영](operations.ko.md)

릴리즈 ZIP을 받았다면 [설치](start.ko.md)로 이동하세요. 직접 빌드하려면 Windows x64와 Node.js 24 이상이 필요합니다.

## 빌드와 시험

문서만 바꿨다면 소스 루트에서 `node --test test/docs.test.mjs`를 실행하세요. 두 언어 문서, 상대 링크, 코드 예시의 일치, 설치본의 문서 배치를 확인합니다. 예시 명령을 모두 실행하는 시험은 아닙니다.

CLI를 직접 시험하면서 `USERPROFILE`과 `APPDATA`를 임시 프로필로 돌렸다면 그 안에 `%APPDATA%\Microsoft\Windows\Start Menu\Programs\Startup` 폴더도 만드세요. `status --json`은 로그인 시 시작을 꺼 두어도 이 폴더를 확인합니다. 없으면 `Windows Startup folder unavailable`로 끝날 수 있습니다.

전체 빌드에는 npm과 Rust 컴파일러(PATH의 `rustc`), 동작하는 Windows 링커도 필요합니다. 빌드는 Windows SDK 리소스 컴파일러(`rc.exe`)가 있으면 이를 사용해 `logon.exe`에 표시 이름 **Ilson Server**를 붙입니다. 새 소스 체크아웃에서 각 단계는 앞 단계가 성공한 뒤에만 실행하세요.

```powershell
npm ci
npm run build:launcher
npm run check
npm test
```

관리 화면의 브라우저 시험은 설치된 Edge나 Chrome 또는 `ILSON_TEST_BROWSER`에 지정한 프로그램을 사용합니다. 없으면 건너뛴 것으로 표시합니다.

`src/host-child.ts`, 호스트 명령, 모델 전송 방식을 바꾼 뒤에는 이 체크아웃을 실행하는 마당 시험도 돌리세요. 마당 체크아웃이 없으면 명령이 실패합니다.

```powershell
node scripts/test-madang.mjs "<MADANG>"
```

빌드는 `bin/launcher.exe`와 `bin/logon.exe`를 만듭니다. 두 실행 파일과 잠긴 의존성이 npm 캐시에 있으면, 이미 있는 상위 폴더 아래의 **새** 절대 경로에 오프라인으로 설치합니다. 설치 프로그램은 import를 확인하고 런타임과 운영 문서를 함께 준비합니다. 실행 중인 서비스는 현재 설치본에 그대로 남습니다.

## 설치본 만들기

```powershell
node install.mjs --to "<ILSON_APP>"
Set-Location -LiteralPath "<ILSON_APP>"
```

기본 설치에는 서버와 CLI가 포함됩니다. 웹 관리 화면과 전용 실행기를 포함하려면 Windows x64용 Node.js 24.18.0과 Windows SDK 리소스 컴파일러를 사용해 위 설치 명령 대신 [관리 앱 설치 절차](../manager/README.ko.md#설치)를 따르세요. 설치할 때마다 새 경로를 쓰세요.

## 포터블 ZIP 빌드

Windows x64용 Node.js 24.18.0과 Windows SDK 리소스 컴파일러로 소스 루트에서 실행합니다. 새 오프라인 빌드만 압축하며 사용자 홈과 기존 설치본은 포함하지 않습니다. 출력 폴더에 생성된 ZIP의 실제 경로로 `<ZIP>`을 바꾸세요.

```powershell
node manager/build-portable.mjs "<OUTPUT>"
node manager/tests/portable.mjs "<ZIP>"
```

[포터블 사용법](../manager/README.ko.md#포터블-zip)

## 독립 설치기 빌드

깨끗한 `--manager` 빌드를 만들고 소스 루트에서 아래 명령을 실행하세요. 첫 명령은 설치본과 같은 버전의 새 파일을 만듭니다. 두 번째 명령은 임시 위치에서 설치와 복구, 모의 버전 업데이트, 제거를 시험합니다. 출력 파일은 설치 폴더 밖에 두세요.

```powershell
node manager/build-setup.mjs "<ILSON_APP>" "<OUTPUT>\Ilson-Setup.exe"
node manager/tests/setup.mjs "<OUTPUT>\Ilson-Setup.exe"
```

[클라이언트 연결](start.ko.md) · [기존 서버 업그레이드](operations.ko.md#업그레이드와-일시-중지)
