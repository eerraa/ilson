# 명령

모든 명령에 `--json`을 붙이면 JSON으로 답합니다. 규칙에 걸리면 이유를 표준 오류에 적고 종료 코드 2로 끝나며, 저장된 것은 바뀌지 않습니다.

| 명령 | 하는 일 |
|---|---|
| `book <방> <회원> <날짜> <시작> <끝>` | 예약을 잡습니다. |
| `move <번호> <날짜> <시작> <끝>` | 같은 방 안에서 예약을 옮기고 요금을 다시 계산합니다. |
| `cancel <번호>` | 예약을 취소합니다. |
| `day <날짜>` | 그날의 방 현황을 보여 줍니다. |
| `close <날짜> [--room <방>] [--reason <이유>]` | 휴무로 정합니다. 방을 안 적으면 전체 휴무입니다. |
| `report <달>` | 방별 이용 시간, 건수, 매출을 보여 줍니다. |
| `remind "<날짜> <시각>"` | 그 시각에 퇴실 알림을 보낼 예약을 보여 줍니다. |
| `calendar <달>` | 그 달에 시작하는 예약을 iCalendar 글로 내보냅니다. |
| `prune <날짜>` | 그 날짜가 되기 전에 끝난 예약을 지웁니다. |

## JSON

- `book`, `move`: `{ id, room, member, date, start, end, price }`
- `day`: `{ date, rooms: [{ room, bookings: [{ id, member, start, end }], free: [{ start, end }] }] }`
  - `bookings`는 그 날짜에 방을 쓰는 예약 전부이고, 먼저 시작한 것부터 나옵니다.
  - `free`는 그 날짜 안에서 아직 비어 있는 영업시간입니다. 휴무면 비어 있습니다.
- `report`: `{ month, rooms: [{ room, minutes, count, revenue }] }`
- `remind`: `{ at, bookings: [{ id, room, member }] }`
- `prune`: `{ removed }`
