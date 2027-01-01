# 견적서 만들기

견적 내용을 적은 JSON 파일을 글, HTML, CSV 견적서나 한 줄 요약으로 바꿉니다. 영업팀 PC에는 `release` 폴더만 복사해서 씁니다.

```
node release/quote.mjs render 견적.json --format html
node release/quote.mjs summary 1월.json 2월.json
```

- 견적 파일 쓰는 법과 출력: [docs/input.md](docs/input.md)
- 금액 계산 규칙: [docs/money.md](docs/money.md)
- 빌드와 배포 준비: [docs/release.md](docs/release.md)

| 폴더 | 내용 |
|---|---|
| `src` | 프로그램 소스 |
| `templates` | 글과 HTML 견적서의 틀. 여러 틀이 함께 쓰는 조각은 `partials`에 있습니다. |
| `locales` | 한국어와 영어 문구 |
| `samples` | 배포할 때마다 결과를 만들어 두는 예시 견적 |
| `release` | 영업팀에 나가는 완성본. 직접 고치지 않고 빌드로만 만듭니다. |

`npm test`는 `release/quote.mjs`를 실행해서 봅니다.
