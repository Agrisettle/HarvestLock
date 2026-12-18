import { StrictMode } from "react";
import { createRoot } from "react-dom/client";
import "./index.css";
import { CooperativeOnboardingPage } from "./components/CooperativeOnboardingPage.tsx";
import type { CooperativeLang } from "./data/cooperativeOnboarding.ts";

const docLang = document.documentElement.lang;
const lang: CooperativeLang =
  docLang === "ha" || docLang === "yo" || docLang === "ig" ? docLang : "en";

createRoot(document.getElementById("root")!).render(
  <StrictMode>
    <CooperativeOnboardingPage lang={lang} />
  </StrictMode>,
);
