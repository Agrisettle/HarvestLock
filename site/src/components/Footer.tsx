import "./Footer.css";

export function Footer() {
  return (
    <footer className="footer">
      <div className="wrap footer-inner">
        <div className="footer-brand">
          <img src="/favicon.png" alt="" width={20} height={20} />
          <span>HarvestLock</span>
          <span className="footer-org">
            part of{" "}
            <a href="https://github.com/Agrisettle" target="_blank" rel="noreferrer">
              Agrisettle
            </a>{" "}
            (<a href="https://www.linkedin.com/company/agrisettle" target="_blank" rel="noreferrer">
              LinkedIn
            </a>)
          </span>
        </div>

        <div className="footer-links">
          <a href="/cooperatives.html">For cooperatives</a>
          <a href="/roles.html">Roles &amp; responsibilities</a>
          <a href="https://github.com/Agrisettle/HarvestLock" target="_blank" rel="noreferrer">
            GitHub
          </a>
          <a
            href="https://github.com/Agrisettle/HarvestLock/blob/main/docs/PRD.md"
            target="_blank"
            rel="noreferrer"
          >
            PRD
          </a>
          <a
            href="https://github.com/Agrisettle/HarvestLock/blob/main/LICENSE"
            target="_blank"
            rel="noreferrer"
          >
            Apache-2.0
          </a>
          {import.meta.env.VITE_BUILD_SHA && <span>build {import.meta.env.VITE_BUILD_SHA}</span>}
        </div>
      </div>
    </footer>
  );
}
