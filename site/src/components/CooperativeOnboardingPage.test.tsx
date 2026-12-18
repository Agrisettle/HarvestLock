import { render, screen } from "@testing-library/react";
import { describe, expect, it } from "vitest";
import { CooperativeOnboardingPage } from "./CooperativeOnboardingPage";
import { COOPERATIVE_ONBOARDING_CONTENT, type CooperativeLang } from "../data/cooperativeOnboarding";

describe("CooperativeOnboardingPage", () => {
  const languages: CooperativeLang[] = ["en", "ha", "yo", "ig"];

  it.each(languages)("renders localised content, audio walkthrough, and language links for %s", (lang) => {
    render(<CooperativeOnboardingPage lang={lang} />);
    const expected = COOPERATIVE_ONBOARDING_CONTENT[lang];

    expect(screen.getByRole("heading", { level: 1, name: expected.heading })).toBeInTheDocument();
    expect(screen.getByRole("heading", { level: 2, name: expected.walkthroughTitle })).toBeInTheDocument();
    expect(screen.getByLabelText(expected.audioLabel)).toHaveAttribute("src", expected.audioSrc);

    for (const concept of expected.concepts) {
      expect(screen.getByRole("heading", { level: 3, name: concept.title })).toBeInTheDocument();
    }

    const currentLink = screen.getByRole("link", { name: expected.nativeName });
    expect(currentLink).toHaveAttribute("aria-current", "page");
  });
});
