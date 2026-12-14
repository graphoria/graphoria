export const isAscii = (value: string): boolean => /^\p{ASCII}*$/u.test(value);
