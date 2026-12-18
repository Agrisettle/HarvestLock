import "./CooperativeOnboarding.css";
import { Footer } from "./Footer";
import {
  COOPERATIVE_LANGUAGE_LINKS,
  COOPERATIVE_ONBOARDING_CONTENT,
  type CooperativeLang,
} from "../data/cooperativeOnboarding";

export interface CooperativeOnboardingPageProps {
  lang?: CooperativeLang;
}

export function CooperativeOnboardingPage({ lang = "en" }: CooperativeOnboardingPageProps) {
  const content = COOPERATIVE_ONBOARDING_CONTENT[lang] ?? COOPERATIVE_ONBOARDING_CONTENT.en;

  return (
    <>
      <a href="#coop-content" className="skip-link">
        Skip to content
      </a>
      <main id="coop-content" tabIndex={-1} lang={content.lang}>
        <section className="roles-hero" aria-labelledby="coop-hero-title">
          <div className="wrap">
            <a href="/" className="roles-back" aria-label="Back to HarvestLock homepage">
              <span aria-hidden="true">←</span> {content.backLabel}
            </a>

            <nav className="coop-lang-nav" aria-label={content.languageSwitcherLabel}>
              <span className="coop-lang-label">{content.languageSwitcherLabel}:</span>
              {COOPERATIVE_LANGUAGE_LINKS.map((item) => (
                <a
                  key={item.code}
                  href={item.href}
                  hrefLang={item.code}
                  lang={item.code}
                  className="coop-lang-link"
                  aria-current={item.code === content.lang ? "page" : undefined}
                >
                  {item.label}
                </a>
              ))}
            </nav>

            <span className="eyebrow">{content.eyebrow}</span>
            <h1 id="coop-hero-title">{content.heading}</h1>
            <p className="lede">{content.lede}</p>
          </div>
        </section>

        <section className="roles-section" aria-labelledby="coop-walkthrough-title">
          <div className="wrap">
            <h2 id="coop-walkthrough-title">{content.walkthroughTitle}</h2>
            <p>{content.walkthroughIntro}</p>
            <div className="coop-audio-box">
              <audio
                controls
                preload="none"
                src={content.audioSrc}
                aria-label={content.audioLabel}
                className="coop-audio-player"
              >
                Your browser does not support the audio element.
              </audio>
              <p className="coop-audio-note">{content.audioPendingNote}</p>
              <div className="coop-transcript">
                <h3>{content.transcriptTitle}</h3>
                <ul>
                  {content.transcriptLines.map((line) => (
                    <li key={line}>{line}</li>
                  ))}
                </ul>
              </div>
            </div>
          </div>
        </section>

        <section className="roles-section" aria-labelledby="coop-concepts-title">
          <div className="wrap">
            <h2 id="coop-concepts-title">{content.conceptsTitle}</h2>
            <div className="coop-concepts-grid">
              {content.concepts.map((concept) => (
                <article key={concept.title} className="roles-card">
                  <h3>{concept.title}</h3>
                  <p>{concept.body}</p>
                </article>
              ))}
            </div>
          </div>
        </section>

        <section className="roles-section" aria-labelledby="coop-steps-title">
          <div className="wrap">
            <h2 id="coop-steps-title">{content.stepsTitle}</h2>
            <ol className="coop-steps-list">
              {content.steps.map((step) => (
                <li key={step}>{step}</li>
              ))}
            </ol>
          </div>
        </section>

        <section className="roles-section" aria-labelledby="coop-safety-title">
          <div className="wrap">
            <h2 id="coop-safety-title">{content.safetyTitle}</h2>
            <div className="roles-card">
              <ul>
                {content.safetyPoints.map((point) => (
                  <li key={point}>{point}</li>
                ))}
              </ul>
              <p>{content.testnetNote}</p>
            </div>
          </div>
        </section>
      </main>
      <Footer />
    </>
  );
}
