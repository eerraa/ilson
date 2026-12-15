# 소스에서 일손 빌드하기

[English](build.md) | **한국어**

[일손](../README.ko.md) · [시작하기](start.ko.md) · [권한](access.ko.md) · [에이전트](agent.ko.md) · [서버 운영](operations.ko.md)

릴리즈 ZIP을 받았다면 [설치](start.ko.md)로 이동하세요. 직접 빌드하려면 Windows x64와 Node.js 24 이상이 필요합니다.

## 빌드와 시험

npm과 Rust 컴파일러(PATH의 `rustc`), 동작하는 Windows 링커도 필요합니다. 빌드는 Windows SDK 리소스 컴파일러(`rc.exe`)가 있으면 이를 사용해 `logon.exe`에 표시 이름 **Ilson Server**를 붙입니다. 새 소스 체크아웃에서 각 단계는 앞 단계가 성공한 뒤에만 실행하세요.

```powershell
npm ci
npm run build:launcher
npm run check
node --test
```

빌드는 `bin/launcher.exe`와 `bin/logon.exe`를 만듭니다. 두 실행 파일과 잠긴 의존성이 npm 캐시에 있으면, 이미 있는 상위 폴더 아래의 **새** 절대 경로에 오프라인으로 설치합니다. 설치 프로그램은 import를 확인하고 런타임과 운영 문서를 함께 준비합니다. 실행 중인 서비스는 현재 설치본에 그대로 남습니다.

## 설치본 만들기

```powershell
node install.mjs --to "<ILSON_APP>"
Set-Location -LiteralPath "<ILSON_APP>"
```

기본 설치에는 서버와 CLI가 포함됩니다. 관리 앱을 포함하려면 .NET 8 SDK를 설치하고 위 설치 명령 대신 [관리 앱 설치 절차](../manager/README.ko.md#설치)를 따르세요. 설치할 때마다 새 경로를 쓰세요.

[클라이언트 연결](start.ko.md) · [기존 서버 업그레이드](operations.ko.md#업그레이드와-일시-중지)
