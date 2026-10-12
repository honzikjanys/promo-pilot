import type { Metadata } from "next";
import "./styles.css";

export const metadata: Metadata = {
  title: "PromoPilot | Promo akce",
  description: "Plánování promo akcí v klientských pracovních prostorech.",
};

export default function RootLayout({ children }: Readonly<{ children: React.ReactNode }>) {
  return <html lang="cs"><body>{children}</body></html>;
}