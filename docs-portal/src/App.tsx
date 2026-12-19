import { useMemo, useState } from "react";
import docsData from "./generated/docsData.json";

type SectionId = "concepts" | "api" | "contracts" | "sdk" | "tutorials" | "glossary";

interface NavItem {
  id: SectionId;
  label: string;
}

const NAV_ITEMS: NavItem[] = [
  { id: "concepts", label: "Concepts & Architecture" },
  { id: "api", label: "API Reference (OpenAPI)" },
  { id: "contracts", label: "Contract Reference" },
  { id: "sdk", label: "SDK & Integration Guides" },
  { id: "tutorials", label: "Tutorials & First PR" },
  { id: "glossary", label: "Status & Error Glossary" },
];

export function App() {
  const [section, setSection] = useState<SectionId>("concepts");
  const [query, setQuery] = useState("");
  const q = query.trim().toLowerCase();

  const filteredRoutes = useMemo(() => {
    if (!q) return docsData.openApi.routes;
    return docsData.openApi.routes.filter(
      (r) =>
        r.path.toLowerCase().includes(q) ||
        r.method.toLowerCase().includes(q) ||
        r.operationId.toLowerCase().includes(q) ||
        r.summary.toLowerCase().includes(q) ||
        r.description.toLowerCase().includes(q),
    );
  }, [q]);

  const filteredMethods = useMemo(() => {
    if (!q) return docsData.contractMethods;
    return docsData.contractMethods.filter(
      (m) =>
        m.name.toLowerCase().includes(q) ||
        m.category.toLowerCase().includes(q) ||
        m.auth.toLowerCase().includes(q) ||
        m.description.toLowerCase().includes(q),
    );
  }, [q]);

  const filteredStatuses = useMemo(() => {
    if (!q) return docsData.glossary.statuses;
    return docsData.glossary.statuses.filter(
      (s) => s.name.toLowerCase().includes(q) || s.description.toLowerCase().includes(q),
    );
  }, [q]);

  const filteredErrors = useMemo(() => {
    if (!q) return docsData.glossary.errors;
    return docsData.glossary.errors.filter(
      (e) =>
        e.name.toLowerCase().includes(q) ||
        String(e.code).includes(q) ||
        e.description.toLowerCase().includes(q),
    );
  }, [q]);

  const isSearching = q.length > 0;

  return (
    <div className="docs-shell">
      <aside className="docs-sidebar" aria-label="Documentation sections">
        <div>
          <h1 className="docs-brand">HarvestLock Docs</h1>
          <p className="docs-subtitle">API v{docsData.openApi.version} · Soroban Escrow</p>
        </div>

        <nav className="docs-nav">
          {NAV_ITEMS.map((item) => (
            <button
              key={item.id}
              type="button"
              aria-current={!isSearching && section === item.id ? "page" : undefined}
              onClick={() => {
                setQuery("");
                setSection(item.id);
              }}
            >
              {item.label}
            </button>
          ))}
        </nav>
      </aside>

      <main className="docs-main">
        <div className="docs-topbar">
          <div className="docs-search-wrap">
            <label htmlFor="docs-search-input" className="sr-only" style={{ position: "absolute", width: 1, height: 1, overflow: "hidden" }}>
              Search documentation
            </label>
            <input
              id="docs-search-input"
              type="search"
              className="docs-search"
              value={query}
              onChange={(e) => setQuery(e.target.value)}
              placeholder="Search API routes, contract methods, errors, or guides…"
              aria-label="Search documentation"
            />
          </div>
          <span className="docs-badge">
            {docsData.openApi.routes.length} API routes · {docsData.contractMethods.length} contract methods
          </span>
        </div>

        {isSearching && (
          <section aria-label="Search results">
            <h2>Search results for &ldquo;{query}&rdquo;</h2>
            <p className="muted">
              Found {filteredRoutes.length} API route(s), {filteredMethods.length} contract method(s),{" "}
              {filteredStatuses.length} status(es), and {filteredErrors.length} error(s).
            </p>
          </section>
        )}

        {(isSearching || section === "concepts") && (
          <section aria-labelledby="concepts-heading">
            <h2 id="concepts-heading">Concepts &amp; Transparency Ladder</h2>
            <div className="docs-card">
              <h3>Two-Repository Architecture</h3>
              <p className="muted">
                HarvestLock splits on-chain settlement logic (<code>Agrisettle/HarvestLock-Contracts</code>) from the
                off-chain API, Postgres cache, and three role-specific web apps (<code>Agrisettle/HarvestLock</code>:
                buyer-app, coop-pwa, warehouse-app).
              </p>
              <p className="muted">
                Every state-changing transaction is built unsigned by the API, signed in the party&apos;s own Freighter
                wallet, and submitted back through <code>POST /transactions/submit</code>.
              </p>
            </div>
            <div className="docs-card">
              <h3>Staged Disbursement — The Transparency Ladder</h3>
              <table className="docs-table">
                <thead>
                  <tr>
                    <th>Rung</th>
                    <th>Mechanism</th>
                    <th>Settlement Behaviour</th>
                  </tr>
                </thead>
                <tbody>
                  <tr>
                    <td><strong>Rung 1</strong></td>
                    <td>Transparent allocation (default)</td>
                    <td>Settles lump sum to the cooperative wallet; member shares are recorded on-chain for transparency.</td>
                  </tr>
                  <tr>
                    <td><strong>Rung 2</strong></td>
                    <td>Opt-in direct payouts</td>
                    <td>Requires explicit cooperative + buyer consent and verified member payout routes. Opted-in members are paid directly.</td>
                  </tr>
                  <tr>
                    <td><strong>Rung 3</strong></td>
                    <td>Direct by default + service margin</td>
                    <td>Cooperative receives only its configured service margin (<code>coop_margin_bps</code>); remainder flows directly to members.</td>
                  </tr>
                </tbody>
              </table>
            </div>
          </section>
        )}

        {(isSearching || section === "api") && (
          <section aria-labelledby="api-heading">
            <h2 id="api-heading">API Reference (from OpenAPI {docsData.openApi.version})</h2>
            <p className="muted">{docsData.openApi.description}</p>
            {filteredRoutes.map((route) => (
              <article key={route.id} className="docs-card">
                <div className="route-header">
                  <span className={`method-pill method-${route.method}`}>{route.method}</span>
                  <code className="route-path">{route.path}</code>
                  {route.operationId && <span className="docs-badge">{route.operationId}</span>}
                </div>
                {route.summary && <p><strong>{route.summary}</strong></p>}
                {route.description && <p className="muted">{route.description}</p>}
                {route.requestBody && (
                  <p className="mono muted">
                    Request body ({route.requestBody.required ? "required" : "optional"}):{" "}
                    {route.requestBody.schemaRef || route.requestBody.properties.join(", ")}
                  </p>
                )}
                {route.responses.length > 0 && (
                  <p className="mono muted">
                    Responses: {route.responses.map((r) => `${r.status} (${r.description})`).join(" · ")}
                  </p>
                )}
              </article>
            ))}
          </section>
        )}

        {(isSearching || section === "contracts") && (
          <section aria-labelledby="contracts-heading">
            <h2 id="contracts-heading">Soroban Escrow Contract Reference</h2>
            <p className="muted">Source: {docsData.contractsRepo.source}</p>
            {filteredMethods.map((method) => (
              <article key={method.name} className="docs-card">
                <div className="route-header">
                  <code className="route-path">{method.name}{method.signature}</code>
                  <span className="docs-badge">{method.category}</span>
                  <span className="docs-badge">Auth: {method.auth}</span>
                </div>
                <p className="muted">{method.description}</p>
              </article>
            ))}
          </section>
        )}

        {!isSearching && section === "sdk" && (
          <section aria-labelledby="sdk-heading">
            <h2 id="sdk-heading">SDK &amp; Integration Guides</h2>
            <div className="docs-card">
              <h3>1. Transaction Build → Sign → Submit Pattern</h3>
              <pre className="code-block">
{`// 1. Build unsigned XDR from HarvestLock API
const { xdr } = await fetch(\`\${API_URL}/commitments/\${contractId}/tx/lock\`, {
  method: "POST",
  headers: { "content-type": "application/json" },
  body: JSON.stringify({ sourcePublicKey: buyerAddress }),
}).then((r) => r.json());

// 2. Sign in the party's Freighter wallet (never send secret keys to API)
const { signedTxXdr } = await signTransaction(xdr, { networkPassphrase });

// 3. Submit signed envelope and poll /transactions/:hash if PENDING
const result = await fetch(\`\${API_URL}/transactions/submit\`, {
  method: "POST",
  headers: { "content-type": "application/json" },
  body: JSON.stringify({ signedXdr: signedTxXdr, contractId }),
}).then((r) => r.json());`}
              </pre>
            </div>
            <div className="docs-card">
              <h3>2. Multi-Party Proposals (Cancel, Reassign Buyer, Resolve Dispute, Rung 2 Consent)</h3>
              <p className="muted">
                Multi-party operations stage a Soroban auth entry proposal via <code>/propose</code>, collect
                individual signatures via <code>signAuthEntry</code> + <code>/sign</code>, and finalize via{" "}
                <code>/transactions/submit</code> once all required signers have approved.
              </p>
            </div>
          </section>
        )}

        {!isSearching && section === "tutorials" && (
          <section aria-labelledby="tutorials-heading">
            <h2 id="tutorials-heading">Tutorials &amp; First PR Walkthrough</h2>
            {docsData.walkthrough.map((step) => (
              <article key={step.title} className="docs-card">
                <h3>{step.title}</h3>
                <pre className="code-block">{step.body}</pre>
              </article>
            ))}
          </section>
        )}

        {(isSearching || section === "glossary") && (
          <section aria-labelledby="glossary-heading">
            <h2 id="glossary-heading">Contract Status &amp; Error Glossary</h2>
            <div className="docs-card">
              <h3>Commitment Statuses</h3>
              <table className="docs-table">
                <thead>
                  <tr>
                    <th>Status</th>
                    <th>Meaning</th>
                    <th>Final?</th>
                  </tr>
                </thead>
                <tbody>
                  {filteredStatuses.map((s) => (
                    <tr key={s.name}>
                      <td><code>{s.name}</code></td>
                      <td>{s.description}</td>
                      <td>{s.final}</td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>

            <div className="docs-card">
              <h3>Contract Errors</h3>
              <table className="docs-table">
                <thead>
                  <tr>
                    <th>Code</th>
                    <th>Name</th>
                    <th>Meaning</th>
                  </tr>
                </thead>
                <tbody>
                  {filteredErrors.map((err) => (
                    <tr key={err.code}>
                      <td><code>#{err.code}</code></td>
                      <td><code>{err.name}</code></td>
                      <td>{err.description}</td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
          </section>
        )}
      </main>
    </div>
  );
}

export default App;
