import { memberDayMinutes } from "./settings.mjs";
import { pieces } from "./span.mjs";
import { usesOn } from "./store.mjs";

/** 이 예약까지 넣으면 회원의 하루 한도를 넘는 날짜가 있는지 본다. */
export function overMemberLimit(booking) {
  return pieces(booking).some(({ date, from, to }) => {
    const used = usesOn(date)
      .filter((use) => use.booking.member === booking.member && use.booking.id !== booking.id)
      .reduce((sum, use) => sum + use.to - use.from, 0);
    return used + to - from > memberDayMinutes;
  });
}
