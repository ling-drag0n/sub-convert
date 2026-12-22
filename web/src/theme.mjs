export const THEME_STORAGE_KEY = "sub-convert-theme";
const THEME_CHANGE_EVENT = "sub-convert-theme-change";

export function readTheme(windowRef = globalThis) {
  const view = windowRef;
  const saved = view.localStorage?.getItem(THEME_STORAGE_KEY);
  if (saved === "dark" || saved === "light") return saved;
  return view.matchMedia?.("(prefers-color-scheme: dark)").matches ? "dark" : "light";
}

export function syncTheme(theme, documentRef = globalThis.document) {
  const root = documentRef?.documentElement;
  if (!root) return;
  root.dataset.theme = theme;
  root.style.colorScheme = theme;
  documentRef.querySelector('meta[name="theme-color"]')?.setAttribute(
    "content",
    theme === "dark" ? "#141413" : "#faf9f5",
  );
}

export function chooseTheme(theme, windowRef = globalThis) {
  windowRef.localStorage?.setItem(THEME_STORAGE_KEY, theme);
  windowRef.dispatchEvent(new windowRef.Event(THEME_CHANGE_EVENT));
}

export function subscribeTheme(listener, windowRef = globalThis) {
  const render = () => {
    const theme = readTheme(windowRef);
    syncTheme(theme, windowRef.document);
    listener(theme);
  };
  const onStorage = (event) => {
    if (event.key === THEME_STORAGE_KEY || event.key === null) render();
  };
  const media = windowRef.matchMedia?.("(prefers-color-scheme: dark)");
  windowRef.addEventListener(THEME_CHANGE_EVENT, render);
  windowRef.addEventListener("storage", onStorage);
  media?.addEventListener("change", render);
  render();
  return () => {
    windowRef.removeEventListener(THEME_CHANGE_EVENT, render);
    windowRef.removeEventListener("storage", onStorage);
    media?.removeEventListener("change", render);
  };
}
