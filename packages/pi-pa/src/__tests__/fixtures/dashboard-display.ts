import { loadSensitivePatterns } from "@pa-platform/pa-core";

// A harmless, explicit project policy match. No real secret or private locator.
export const DISPLAY_MATCH = "restricted note";
export const DISPLAY_MARKUP = `<b>${DISPLAY_MATCH}</b>`;
export const dashboardFixturePatterns = () => loadSensitivePatterns("unused", () => `contents:\n  - '${DISPLAY_MATCH}'`);
