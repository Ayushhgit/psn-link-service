/** Pure helpers for the About Me ownership challenge (runtime-agnostic: Node + Workers). */

const ALPHABET = "ABCDEFGHJKLMNPQRSTUVWXYZ23456789"; // no 0/O/1/I
const CODE_LEN = 8; // 32^8 ≈ 1.1e12

export function generateCode(prefix: string): string {
  const bytes = new Uint8Array(CODE_LEN * 2);
  crypto.getRandomValues(bytes);
  let s = "";
  // rejection sampling keeps the distribution uniform (256 % 32 === 0, so every byte is usable)
  for (let i = 0; s.length < CODE_LEN; i++) s += ALPHABET[bytes[i]! % ALPHABET.length];
  return `${prefix}-${s}`;
}

/** Tolerant of case, spaces, dashes, underscores and full-width chars users add or drop. */
export function aboutMeContainsCode(aboutMe: string, code: string): boolean {
  const norm = (s: string) => s.normalize("NFKC").toUpperCase().replace(/[\s\-_.·]/g, "");
  const c = norm(code);
  return c.length > 0 && norm(aboutMe).includes(c);
}
