import { afterEach, describe, it, expect } from "vitest";
import { cleanup, render, screen } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { App } from "./App";
import docsData from "./generated/docsData.json";

afterEach(() => {
  cleanup();
});

describe("HarvestLock Developer Docs Portal (#601)", () => {
  it("renders all OpenAPI routes when viewing API Reference", async () => {
    const user = userEvent.setup();
    render(<App />);

    await user.click(screen.getByRole("button", { name: "API Reference (OpenAPI)" }));
    for (const route of docsData.openApi.routes) {
      expect(screen.getAllByText(route.path).length).toBeGreaterThan(0);
    }
  });

  it("renders every Soroban contract method in Contract Reference", async () => {
    const user = userEvent.setup();
    render(<App />);

    await user.click(screen.getByRole("button", { name: "Contract Reference" }));
    for (const method of docsData.contractMethods) {
      expect(screen.getByText(new RegExp(`^${method.name}\\(`))).toBeInTheDocument();
    }
  });

  it("filters API routes, contract methods, and glossary entries via search", async () => {
    const user = userEvent.setup();
    render(<App />);

    const searchInput = screen.getByRole("searchbox", { name: "Search documentation" });
    await user.type(searchInput, "settle");

    expect(screen.getByText(/Search results for/i)).toBeInTheDocument();
    expect(screen.getByText(/^settle\(\)/)).toBeInTheDocument();
    expect(screen.getByText("Settled")).toBeInTheDocument();
  });
});
