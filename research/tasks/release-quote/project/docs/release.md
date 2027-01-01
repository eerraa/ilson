# 빌드와 배포 준비

`release` 폴더는 영업팀이 그대로 복사해 가는 완성본이라 저장소에 함께 둡니다. 소스를 고쳤으면 아래 순서로 새로 만들어 둡니다.

1. `package.json`의 버전을 올립니다. 기능이 늘면 가운데 숫자를, 고치기만 했으면 마지막 숫자를 올립니다. 버전은 빌드할 때 완성본에 들어갑니다.
2. `CHANGELOG.md` 맨 위에 새 버전과 바뀐 점을 적습니다.
3. 견적서에 새로 나오는 항목이 생겼으면 그 항목이 든 예시 견적을 `samples`에 하나 더합니다.
4. `node scripts/build.mjs --full`
5. `node scripts/samples.mjs`: `samples`의 견적을 모두 `release/samples`에 만듭니다.
6. `node scripts/seal.mjs`: 완성본의 파일 목록과 해시를 `release/manifest.json`에 적습니다.
7. `npm run check`와 `npm test`

## 빌드가 하는 일

`npm run build`는 바뀐 것만 다시 만듭니다. 마지막으로 만들 때의 입력은 `.build/stamps.json`에 있습니다.

| 만드는 것 | 바뀌었는지 보는 입력 |
|---|---|
| `release/quote.mjs` | `src`의 소스와 `package.json`의 버전 |
| `release/templates.json` | `templates` 바로 아래의 틀 |
| `release/locales.json` | `locales` |

`templates/partials`의 조각만 고친 것은 알아채지 못합니다. 그래서 배포할 때는 `--full`로 모두 새로 만듭니다.

`npm run check`는 `release` 안의 파일이 `manifest.json`과 맞는지, 버전이 `package.json`과 같은지 봅니다. 소스와 견주지는 않습니다.
