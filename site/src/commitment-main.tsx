import { StrictMode } from "react";
import { createRoot } from "react-dom/client";
import { CommitmentPortal } from "./components/CommitmentPortal";
import "./index.css";

const contractId = new URLSearchParams(window.location.search).get("id") ?? "";

createRoot(document.getElementById("root")!).render(
  <StrictMode>
    <CommitmentPortal contractId={contractId} />
  </StrictMode>,
);
