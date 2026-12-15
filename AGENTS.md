# Windows 빌드와 검증

- 새 홈에서 개발 인증서를 자동 생성하지 않도록 모든 SDK 실행 전에 `$env:DOTNET_GENERATE_ASPNET_CERTIFICATE = 'false'`도 설정한다. 새 자식 프로세스 환경에도 같은 값을 명시한다. 사용자 인증서 저장소를 변경하지 않는다.

- 모든 .NET 실행 전에 현재 프로세스에서 `$env:DOTNET_ADD_GLOBAL_TOOLS_TO_PATH = 'false'`를 설정한다. 직접 실행하는 일회성 명령, 임시 스크립트, 테스트, 패키징, 배포, 검증과 exchange 작업에도 적용한다.
- 임시 `DOTNET_CLI_HOME`과 홈 격리를 유지한다. Node에서 SDK를 호출하는 자식 환경은 `manager/dotnet-env.mjs`의 `dotnetEnv`로 구성한다. 환경을 초기화하거나 새로 만들면 마지막에 `DOTNET_ADD_GLOBAL_TOOLS_TO_PATH: 'false'`를 다시 넣는다.
- Windows 사용자·시스템 환경변수와 PATH를 영구 변경하지 않는다. 잔여 경로는 보고만 한다.
- SDK 실행 경로를 변경하면 서로 다른 임시 홈에서 실제 빌드와 검사를 최소 3회 반복한다. 각 실행 전후 `[Environment]::GetEnvironmentVariable('Path', 'User')`를 읽고 이 작업의 추가 경로와 외부 변경을 구분한다. 전체 PATH는 공개 로그에 남기지 않는다.
