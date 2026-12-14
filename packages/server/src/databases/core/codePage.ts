import { isAscii } from "../../utils/isAscii";

// What fits each code page TextDecoder knows among those of the `SQL_*` collations.
// It reads a byte that stands for no character as a C1 control or as U+FFFD.
const FITTING = new Map(
  [1250, 1251, 1252, 1253, 1254, 1255, 1256, 1257].map((codePage) => {
    const beyondAscii = new TextDecoder(`windows-${codePage}`)
      .decode(Uint8Array.from({ length: 128 }, (_, index) => 128 + index))
      .replace(/[\u0080-\u009f\ufffd]/g, "");

    return [codePage, new RegExp(`^[\\p{ASCII}${beyondAscii}]*$`, "u")];
  }),
);

/**
 * Whether a SQL Server `varchar` in this code page keeps the string as it is: a
 * character the page lacks becomes `?` or a letter that resembles it. Only ASCII is
 * known to fit a page that is not in `FITTING`.
 */
export const fitsCodePage = (value: string, codePage: number | null | undefined): boolean =>
  isAscii(value) || Boolean(codePage && FITTING.get(codePage)?.test(value));

/** The code page that a `SQL_*` collation names, where CP1 stands for 1252. */
export const sqlCollationCodePage = (collation: string | null | undefined): number | undefined => {
  const codePage = collation?.match(/^SQL_\w+_CP(\d+)_\w+$/)?.[1];
  if (!codePage) return undefined;

  return codePage === "1" ? 1252 : Number(codePage);
};
