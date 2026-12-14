import type { FindingDraft } from "../../contracts/review.js";

/** One versioned review criterion: instructions, severity rules and an example. */
export interface CriterionAsset {
  id: string;
  name: string;
  summary: string;
  prompt: string;
  severityGuidance: string;
  exampleFinding?: FindingDraft;
}
