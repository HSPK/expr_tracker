import {createContext, useContext, useLayoutEffect, useState, type ReactNode} from "react";
import {Moon, Sun} from "lucide-react";
import {Button} from "@/components/ui/button";

type Theme = "light" | "dark";
const ThemeContext = createContext<{theme: Theme; toggle: () => void}>({theme: "dark", toggle: () => {}});

export function ThemeProvider({children}: {children: ReactNode}) {
  const [theme, setTheme] = useState<Theme>(() => {
    try {
      const saved = localStorage.getItem("et-theme");
      if (saved === "light" || saved === "dark") return saved;
    } catch { /* Storage may be disabled. */ }
    return matchMedia("(prefers-color-scheme: dark)").matches ? "dark" : "light";
  });
  useLayoutEffect(() => {
    document.documentElement.classList.toggle("dark", theme === "dark");
    document.documentElement.style.colorScheme = theme;
    try {localStorage.setItem("et-theme", theme);} catch { /* Theme still works without storage. */ }
  }, [theme]);
  return <ThemeContext.Provider value={{theme, toggle: () => setTheme(value => value === "dark" ? "light" : "dark")}}>{children}</ThemeContext.Provider>;
}

export const useTheme = () => useContext(ThemeContext);

export function ThemeToggle() {
  const {theme, toggle} = useTheme();
  return <Button variant="ghost" size="icon" aria-label={`Switch to ${theme === "dark" ? "light" : "dark"} theme`} onClick={toggle}>
    {theme === "dark" ? <Sun /> : <Moon />}
  </Button>;
}

export {runColor} from "./run-colors";
