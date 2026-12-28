import { createContext, useContext, useEffect, useState } from "react";

type ResolvedTheme = "light" | "dark" | "system";
const ThemeContext = createContext<ResolvedTheme>("system");

export function useTheme() {
  return useContext(ThemeContext);
}

export function ThemeProvider({ children }: { children: React.ReactNode }) {
  // The head bootstrap applies the OS preference before first paint.
  // Never restore a legacy manual selection from cookies or local storage.
  const [resolvedTheme, setResolvedTheme] = useState<ResolvedTheme>(() =>
    typeof document === "undefined"
      ? "system"
      : document.documentElement.classList.contains("dark") ? "dark" : "light",
  );

  useEffect(() => {
    const mq = window.matchMedia("(prefers-color-scheme: dark)");
    const applyTheme = () => {
      const resolved = mq.matches ? "dark" : "light";
      document.documentElement.dataset.theme = "system";
      document.documentElement.classList.toggle("dark", resolved === "dark");
      document.documentElement.style.colorScheme = resolved;
      setResolvedTheme(resolved);
    };
    applyTheme();
    mq.addEventListener("change", applyTheme);
    return () => mq.removeEventListener("change", applyTheme);
  }, []);

  return <ThemeContext.Provider value={resolvedTheme}>{children}</ThemeContext.Provider>;
}
