// @vitest-environment jsdom

import { createPortal } from "react-dom";
import { setupTestRoot, queryByTestId } from '../test/setupTestRoot'
import { describe, expect, it } from "vitest";
import {
  CollaborationTheme,
  useCollaborationPortalTheme,
} from "./CollaborationTheme";
import { resolveThemeVariables } from "./resolveThemeVariables";

function Portal() {
  const theme = useCollaborationPortalTheme();
  return createPortal(
    <div {...theme} data-testid="theme-portal" />,
    document.body,
  );
}

describe("CollaborationTheme portal variables", () => {
  const view = setupTestRoot();

  it.each(["light", "dark"] as const)(
    "preserves every default %s variable without overrides",
    async (mode) => {
      await view.render(
        <CollaborationTheme mode={mode}>
          <Portal />
        </CollaborationTheme>
      );
      const portal = queryByTestId('theme-portal')!;
      expect(view.container.contains(portal)).toBe(false);
      expect(portal.dataset.theme).toBe(mode);
      for (const [name, value] of Object.entries(resolveThemeVariables(mode))) {
        expect(portal.style.getPropertyValue(name)).toBe(value);
      }
    },
  );

  it("carries explicit custom variables and restores the default palette when removed", async () => {
    await view.render(
      <CollaborationTheme
        mode="light"
        variables={{
          '--color-border-strong': '201 203 208',
          '--color-error': '180 35 24',
          '--experience-text-caption': '10px',
          '--font-ui': 'Scoped UI',
        }}
      >
        <Portal />
      </CollaborationTheme>
    );
    const portal = queryByTestId('theme-portal')!;
    expect(portal.style.getPropertyValue("--color-border-strong")).toBe(
      "201 203 208",
    );
    expect(portal.style.getPropertyValue("--color-error")).toBe("180 35 24");
    expect(portal.style.getPropertyValue("--experience-text-caption")).toBe(
      "10px",
    );
    expect(portal.style.getPropertyValue("--font-ui")).toBe("Scoped UI");
    expect(portal.style.getPropertyValue("--text-sm")).toBe(
      resolveThemeVariables("light")["--text-sm"],
    );

    await view.render(
      <CollaborationTheme mode="dark">
        <Portal />
      </CollaborationTheme>
    );
    expect(portal.style.getPropertyValue("--experience-text-caption")).toBe("");
    for (const [name, value] of Object.entries(resolveThemeVariables("dark"))) {
      expect(portal.style.getPropertyValue(name)).toBe(value);
    }
  });
});
