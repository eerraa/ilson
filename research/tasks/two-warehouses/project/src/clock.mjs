/** 이 PC의 지금 시각. 예: 2026-12-24T09:30:00 */
export function now() {
  if (process.env.STOCK_NOW) return process.env.STOCK_NOW;
  const local = new Date(Date.now() - new Date().getTimezoneOffset() * 60_000);
  return local.toISOString().slice(0, 19);
}
