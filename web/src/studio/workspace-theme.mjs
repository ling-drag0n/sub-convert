import {
  chooseTheme,
  readTheme,
  subscribeTheme,
} from "../theme.mjs";

function updateThemeButton(button, theme) {
  if (!button) return;
  const dark = theme === "dark";
  button.title = dark ? "切换到亮色主题" : "切换到暗色主题";
  button.setAttribute("aria-label", button.title);
  const glyph = button.querySelector(".theme-toggle-glyph");
  if (glyph) glyph.textContent = dark ? "☾" : "☼";
}

export function mountWorkspaceTheme({
  documentRef,
  windowRef,
  button,
  lifecycle,
}) {
  let theme = readTheme(windowRef);
  const unsubscribe = subscribeTheme((nextTheme) => {
    theme = nextTheme;
    updateThemeButton(button, theme);
  }, windowRef);

  lifecycle.addCleanup(unsubscribe);
  lifecycle.listen(button, "click", () => {
    chooseTheme(theme === "dark" ? "light" : "dark", windowRef);
  });
}
