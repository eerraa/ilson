export const rooms = {
  A: { name: "A룸", weekday: 6000, weekend: 8000 },
  B: { name: "B룸", weekday: 4500, weekend: 6000 },
  C: { name: "C룸", weekday: 3000, weekend: 4000 },
};

// 일요일부터 토요일까지
export const openHours = [
  { open: "00:00", close: "24:00" },
  { open: "10:00", close: "24:00" },
  { open: "10:00", close: "24:00" },
  { open: "10:00", close: "24:00" },
  { open: "10:00", close: "24:00" },
  { open: "10:00", close: "24:00" },
  { open: "00:00", close: "24:00" },
];

export const slotMinutes = 30;
export const maxBookingMinutes = 8 * 60;
export const memberDayMinutes = 6 * 60;
export const night = { from: "22:00", to: "06:00", rate: 70 };
export const longBooking = { minutes: 4 * 60, discount: 10 };
export const remindBeforeMinutes = 10;
