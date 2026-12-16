import { describe, expect, it } from "vitest";
import {
  boundOverview,
  contentTokens,
  isRepetitiveDetail,
  OVERVIEW_MAX_CHARS,
  OVERVIEW_MAX_SENTENCES,
  tokenSimilarity,
} from "../src/review/text.js";

describe("review text bounding", () => {
  it("bounds overviews to a few sentences and a host character limit", () => {
    const long = Array.from(
      { length: 8 },
      (_, index) => `Sentence ${index + 1} describes a confirmed issue and its outcome.`,
    ).join(" ");
    const bounded = boundOverview(long);
    expect(bounded.length).toBeLessThanOrEqual(OVERVIEW_MAX_CHARS);
    expect(
      bounded.split(/(?<=[.!?])\s+/).filter((sentence) => sentence.length > 0),
    ).toHaveLength(OVERVIEW_MAX_SENTENCES);
    expect(bounded).not.toContain("Sentence 4");

    const singleHuge = `${"detail ".repeat(200)}.`;
    const charBounded = boundOverview(singleHuge);
    expect(charBounded.length).toBeLessThanOrEqual(OVERVIEW_MAX_CHARS);
    expect(charBounded.endsWith("…")).toBe(true);
    expect(boundOverview("   ")).toBe("");
  });

  it("does not split abbreviations, initials or decimal versions as sentences", () => {
    const overview =
      "Updated e.g. the fetch helper for Node 26.4 behavior. Dr. Smith's i.e. note explains v1.2 and A. B. checks. All tests pass.";
    const bounded = boundOverview(overview);
    expect(bounded).toBe(overview);
  });

  it("still splits sentences ending in single-letter words and no.", () => {
    expect(boundOverview("Set x. Set y. Set z. Run tests.")).toBe(
      "Set x. Set y. Set z.",
    );
    expect(boundOverview("There is no. Next one. Third one. Fourth one.")).toBe(
      "There is no. Next one. Third one.",
    );
    expect(boundOverview("Use plan B. Then run. Third. Fourth.")).toBe(
      "Use plan B. Then run. Third.",
    );
  });

  it("preserves mid-sentence initials and acronyms without losing later sentences", () => {
    expect(
      boundOverview("Updated by A. Smith. Second one. Third one. Fourth one."),
    ).toBe("Updated by A. Smith. Second one. Third one.");
    expect(
      boundOverview("Updated by (A. Smith). Second. Third. Fourth."),
    ).toBe("Updated by (A. Smith). Second. Third.");
    expect(
      boundOverview("This is U.S. policy. Second. Third. Fourth."),
    ).toBe("This is U.S. policy. Second. Third.");
  });

  it("normalizes duplicate wording and recognizes repetitive evidence", () => {
    const left = contentTokens("Retry loop ignores the overall deadline");
    const right = contentTokens("Overall deadline is ignored by the retry loop");
    expect(tokenSimilarity(left, right)).toBeGreaterThan(0.8);
    expect(isRepetitiveDetail("the retry loop ignores the overall deadline", "Retry loop ignores the overall deadline and times out.")).toBe(true);
    expect(isRepetitiveDetail("A distinct failure branch returns the wrong status.", "Retry loop ignores the overall deadline.")).toBe(false);
    expect(isRepetitiveDetail("Retry loop also leaks two timers per failure.", "Retry loop ignores the overall deadline and times out.")).toBe(false);
  });
});
