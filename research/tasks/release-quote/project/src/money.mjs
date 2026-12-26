/** 비율을 곱하고 원 미만을 버린다. */
export const share = (amount, part, whole) => (whole === 0 ? 0 : Math.floor((amount * part) / whole));

export const comma = (n) => String(n).replace(/\B(?=(\d{3})+$)/g, ",");
