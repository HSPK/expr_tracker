import {createContext, useContext, useLayoutEffect, useState, type ReactNode} from "react";
import {Check, Monitor, Moon, Sun} from "lucide-react";
import {Button} from "@/components/ui/button";
import {ActionDropdown} from "./action-menu";

type Theme = "light" | "dark";
type Mode = "auto" | Theme;
const modes = [
  {value: "auto", label: "Auto", icon: Monitor},
  {value: "light", label: "Light", icon: Sun},
  {value: "dark", label: "Dark", icon: Moon},
] as const;
const ThemeContext = createContext<{theme: Theme; mode: Mode; setMode: (mode: Mode) => void}>({
  theme: "dark", mode: "auto", setMode: () => {},
});

export function ThemeProvider({children}: {children: ReactNode}) {
  const [mode, setMode] = useState<Mode>(() => {
    try {
      const saved = localStorage.getItem("et-theme");
      if (saved === "light" || saved === "dark") return saved;
    } catch { /* Storage may be disabled. */ }
    return "auto";
  });
  const [media] = useState(() => matchMedia("(prefers-color-scheme: dark)"));
  const [systemDark, setSystemDark] = useState(media.matches);
  const theme = mode === "auto" ? (systemDark ? "dark" : "light") : mode;
  useLayoutEffect(() => {
    const sync = () => setSystemDark(media.matches);
    media.addEventListener("change", sync);
    return () => media.removeEventListener("change", sync);
  }, [media]);
  useLayoutEffect(() => {
    document.documentElement.classList.toggle("dark", theme === "dark");
    document.documentElement.style.colorScheme = theme;
    try {localStorage.setItem("et-theme", mode);} catch { /* Theme still works without storage. */ }
  }, [theme, mode]);
  return <ThemeContext.Provider value={{theme, mode, setMode}}>{children}</ThemeContext.Provider>;
}

export const useTheme = () => useContext(ThemeContext);

export function ThemeToggle() {
  const {mode, setMode} = useTheme();
  const Icon = modes.find(item => item.value === mode)!.icon;
  return <ActionDropdown actions={modes.map(({value, label}) => ({
    label, icon: <Check className={mode === value ? undefined : "invisible"} />, onSelect: () => setMode(value),
  }))}>
    <Button variant="ghost" size="icon" aria-label={`Theme: ${mode}`}><Icon /></Button>
  </ActionDropdown>;
}

export {runColor} from "./run-colors";
