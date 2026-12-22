import { useEffect, useState } from "react";
import { chooseTheme, readTheme, subscribeTheme } from "../theme.mjs";

export function useTheme() {
  const [theme, setTheme] = useState(readTheme);
  useEffect(() => subscribeTheme(setTheme), []);
  return [theme, chooseTheme];
}
