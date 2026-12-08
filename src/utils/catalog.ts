// Small catalogue display helpers (extracted from Cloud.jsx,
// audit P6-12).

// Localise a catalog genre/category string, falling back to the raw
// string when i18next returns the key itself (no translation for
// that category). (Audit P4-15 helper.)
export const genreLabel = (
  t: (key: string) => string,
  cat: string,
): string => {
  const key = 'genre:' + cat;
  const translated = t(key);
  return translated === key ? cat : translated;
};
