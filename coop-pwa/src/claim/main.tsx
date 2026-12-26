import { createRoot } from "react-dom/client";
import { ClaimPage, tokenFromLocation } from "./ClaimPage";
import { PullClaimPage } from "./PullClaimPage";
import "./claim.css";

// `?mode=pull` (or /claim/pull/...) opens the pull-based member claim (#627);
// everything else keeps the cash-out / keep choice page (#520).
const pull = new URLSearchParams(window.location.search).get("mode") === "pull" || /\/claim\/pull\b/.test(window.location.pathname);
createRoot(document.getElementById("root")!).render(pull ? <PullClaimPage token={tokenFromLocation()} /> : <ClaimPage />);
