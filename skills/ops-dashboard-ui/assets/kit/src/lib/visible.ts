const HIDDEN = /(?![\t ])(?!(?<=\p{Extended_Pictographic})\uFE0F)(?!(?<=\p{Extended_Pictographic}[\uFE0F\p{Emoji_Modifier}]?)\u200D\p{Extended_Pictographic})[\p{Cc}\p{Cf}\p{Cn}\p{Co}\p{Zs}\p{Default_Ignorable_Code_Point}\u2028\u2029\u2800\u{1D159}]/gu;
const REORDERING = /[\u202A-\u202E\u2066-\u2069\u200B\u2060\uFEFF]/g;

const marker = (character: string) => `⟨U+${character.codePointAt(0)!.toString(16).toUpperCase().padStart(4, '0')}⟩`;

export const visibleCode = (text: string) => text.replace(HIDDEN, marker);

export const visibleProse = (text: string) => text.replace(REORDERING, marker);
