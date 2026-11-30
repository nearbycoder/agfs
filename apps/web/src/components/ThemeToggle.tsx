import { Moon, Sun } from "lucide-react";
import { useEffect, useState } from "react";
import { applyTheme, resolveTheme, THEME_STORAGE_KEY, type ThemeMode } from "~/lib/browser-helpers";
import { Button } from "~/components/ui/button";

export function ThemeToggle() {
  const [theme, setTheme] = useState<ThemeMode>("light");
  useEffect(() => { const t = resolveTheme(); setTheme(t); applyTheme(t); }, []);
  return (
    <Button
      type="button" size="icon" variant="ghost"
      aria-label={theme === "dark" ? "Switch to light mode" : "Switch to dark mode"}
      onClick={() => { const next: ThemeMode = theme === "dark" ? "light" : "dark"; setTheme(next); applyTheme(next); window.localStorage.setItem(THEME_STORAGE_KEY, next); }}
    >
      {theme === "dark" ? <Sun className="size-4" /> : <Moon className="size-4" />}
    </Button>
  );
}
