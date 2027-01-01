/** 숫자와 전화번호에 쓰는 기호만 있고 숫자가 넉 자 이상인 글 */
export const isPhone = (text) => /^\+?[\d\s().-]+$/.test(text) && digits(text).length >= 4;

export const digits = (text) => text.replace(/\D/g, "");
