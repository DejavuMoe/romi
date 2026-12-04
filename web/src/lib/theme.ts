export type Theme = "light" | "dark"

type Store = Pick<Storage, "getItem" | "setItem">

/**
 * The stored theme, or the system preference when nothing is stored or the
 * browser blocks site storage. `storage` is a getter because a blocked browser
 * can throw on reaching `localStorage` itself.
 */
export function readTheme(storage: () => Store, prefersDark: () => boolean): Theme {
  let saved: string | null = null
  try {
    saved = storage().getItem("theme")
  } catch {}
  return saved ? (saved === "dark" ? "dark" : "light") : prefersDark() ? "dark" : "light"
}

/** Remembers the theme where the browser allows it; the session keeps it either way. */
export function writeTheme(storage: () => Store, theme: Theme) {
  try {
    storage().setItem("theme", theme)
  } catch {}
}
