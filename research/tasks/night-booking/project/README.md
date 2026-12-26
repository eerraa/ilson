# 연습실 예약

합주실 세 곳의 예약을 받는 작은 명령줄 프로그램입니다. 카운터 PC에서 씁니다.

```
node bin/rooms.mjs book A 김하늘 2026-12-24 14:00 16:00
node bin/rooms.mjs day 2026-12-24
```

- 예약 규칙: [docs/rules.md](docs/rules.md)
- 명령과 출력: [docs/cli.md](docs/cli.md)
- 방, 영업시간, 요금표: `src/settings.mjs`

예약은 `data` 폴더에 예약 날짜의 달마다 한 파일로 저장합니다. 다른 폴더를 쓰려면 `ROOMS_DATA`를 지정하세요.

시험은 `npm test`로 돌립니다.
