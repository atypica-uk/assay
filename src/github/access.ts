import type { AssayConfig } from "../config/config.js";
import { AssayError } from "../errors.js";
import { GitHubApiError, GitHubClient } from "./client.js";
import type { GitHubEventPayload } from "./event.js";

/** The result of evaluating one pull-request event against the access policy. */
export interface AccessDecision {
  allowed: boolean;
  reasons: string[];
  repository: string;
  number: number;
  actor: string;
  association: string;
  fork: boolean;
  dependabot: boolean;
  matchedBy?: string;
}

export interface EvaluateAccessOptions {
  config: AssayConfig;
  event: GitHubEventPayload;
  env?: NodeJS.ProcessEnv;
  fetch?: typeof fetch;
  signal?: AbortSignal;
}

const REVIEW_ACTIONS = new Set([
  "opened",
  "synchronize",
  "reopened",
  "edited",
  "ready_for_review",
  undefined,
]);

function encoded(value: string): string {
  return encodeURIComponent(value);
}

function isDependabot(login: string, type?: string): boolean {
  const lower = login.toLowerCase();
  return (
    lower === "dependabot[bot]" ||
    lower === "dependabot" ||
    (type?.toLowerCase() === "bot" && lower.startsWith("dependabot"))
  );
}

function membershipClient(
  config: AssayConfig,
  env: NodeJS.ProcessEnv,
  fetchImpl: typeof fetch | undefined,
  signal?: AbortSignal,
): GitHubClient {
  const token = env[config.github.tokenEnv];
  if (token === undefined || token.trim() === "") {
    throw new AssayError({
      code: "PERMISSION_DENIED",
      message: `Missing GitHub token: set ${config.github.tokenEnv} to check organization or team membership`,
    });
  }
  return new GitHubClient({
    baseUrl: config.github.apiUrl,
    token,
    ...(fetchImpl === undefined ? {} : { fetch: fetchImpl }),
    ...(signal === undefined ? {} : { signal }),
  });
}

async function checkOrganization(
  client: GitHubClient,
  organization: string,
  login: string,
): Promise<boolean> {
  try {
    const response = await client.request(
      `/orgs/${encoded(organization)}/members/${encoded(login)}`,
      { maxBytes: 64_000, allowStatuses: [204, 404] },
    );
    return response.status === 204;
  } catch (error) {
    if (error instanceof GitHubApiError) {
      throw new AssayError({
        code: "PERMISSION_DENIED",
        message: `Cannot verify organization membership for @${login} in ${organization}; grant organization read permission (read:org) or use an authors allowlist (${error.message})`,
        cause: error,
      });
    }
    throw error;
  }
}

async function checkTeam(
  client: GitHubClient,
  team: string,
  login: string,
): Promise<boolean> {
  const slash = team.indexOf("/");
  const organization = team.slice(0, slash);
  const slug = team.slice(slash + 1);
  try {
    const response = await client.request(
      `/orgs/${encoded(organization)}/teams/${encoded(slug)}/memberships/${encoded(login)}`,
      { maxBytes: 64_000, allowStatuses: [200, 404] },
    );
    if (response.status !== 200) return false;
    let parsed: { state?: unknown };
    try {
      parsed = JSON.parse(response.text) as { state?: unknown };
    } catch (error) {
      throw new AssayError({
        code: "PERMISSION_DENIED",
        message: `GitHub returned an unexpected team membership response for ${team}`,
        cause: error,
      });
    }
    return parsed.state === "active";
  } catch (error) {
    if (error instanceof GitHubApiError) {
      throw new AssayError({
        code: "PERMISSION_DENIED",
        message: `Cannot verify team membership for @${login} in ${team}; grant organization read permission (read:org) or use an authors allowlist (${error.message})`,
        cause: error,
      });
    }
    throw error;
  }
}

/** Evaluates a pull_request event against the configured access policy. */
export async function evaluateAccess(
  options: EvaluateAccessOptions,
): Promise<AccessDecision> {
  const { config, event } = options;
  const env = options.env ?? process.env;
  const policy = config.access;
  const pull = event.pull_request;
  const repository = event.repository?.full_name;
  if (pull === undefined || repository === undefined) {
    return {
      allowed: false,
      reasons: ["event is not a pull request for a repository"],
      repository: repository ?? "<unknown>",
      number: event.number ?? 0,
      actor: "<unknown>",
      association: "NONE",
      fork: false,
      dependabot: false,
    };
  }

  const login = pull.user.login;
  const association = (pull.author_association ?? "NONE").toUpperCase();
  const isPrivate = event.repository?.private ?? false;
  const baseRepository = pull.base.repo?.full_name ?? repository;
  const headRepository = pull.head.repo?.full_name;
  const fork =
    pull.head.repo === null ||
    pull.head.repo === undefined ||
    headRepository === undefined ||
    headRepository.toLowerCase() !== baseRepository.toLowerCase();
  const dependabot = isDependabot(login, pull.user.type);
  const reasons: string[] = [];
  const triggerLabels = policy.triggerLabels.map((label) => label.toLowerCase());
  const isLabeled = event.action === "labeled";

  if (!REVIEW_ACTIONS.has(event.action) && !isLabeled) {
    reasons.push(`pull_request action "${event.action}" is not reviewed`);
  }
  if (isLabeled) {
    const addedLabel = event.label?.name;
    if (policy.triggerLabels.length === 0) {
      reasons.push(
        `pull_request action "labeled" is not reviewed because access.triggerLabels is empty`,
      );
    } else if (addedLabel === undefined) {
      reasons.push(
        `pull_request action "labeled" is missing the added label name needed for access.triggerLabels`,
      );
    } else if (!triggerLabels.includes(addedLabel.toLowerCase())) {
      reasons.push(`label ${JSON.stringify(addedLabel)} is not configured in access.triggerLabels`);
    }
  }
  if (isPrivate ? !policy.privateRepositories : !policy.publicRepositories) {
    reasons.push(
      isPrivate
        ? "private repositories are not allowed by the access policy"
        : "public repositories are not allowed by the access policy",
    );
  }
  if (fork && !policy.forkPullRequests) {
    reasons.push("fork pull requests are not allowed by the access policy");
  }
  if (dependabot && !policy.dependabot) {
    reasons.push("Dependabot pull requests are not allowed by the access policy");
  }
  if (reasons.length > 0) {
    return {
      allowed: false,
      reasons,
      repository,
      number: pull.number,
      actor: login,
      association,
      fork,
      dependabot,
    };
  }

  const authors = policy.authors.map((author) => author.toLowerCase());
  const hasLists =
    authors.length > 0 ||
    policy.organizations.length > 0 ||
    policy.teams.length > 0;
  let matchedBy: string | undefined;
  if (authors.includes(login.toLowerCase())) {
    matchedBy = `author:${login}`;
  } else if (policy.organizations.length > 0 || policy.teams.length > 0) {
    const client = membershipClient(config, env, options.fetch, options.signal);
    for (const organization of policy.organizations) {
      if (await checkOrganization(client, organization, login)) {
        matchedBy = `organization:${organization}`;
        break;
      }
    }
    if (matchedBy === undefined) {
      for (const team of policy.teams) {
        if (await checkTeam(client, team, login)) {
          matchedBy = `team:${team}`;
          break;
        }
      }
    }
  }
  if (matchedBy === undefined && !hasLists) {
    if (dependabot && policy.dependabot) {
      matchedBy = "dependabot";
    } else if (new Set<string>(policy.allowedAssociations).has(association)) {
      matchedBy = `association:${association}`;
    }
  }
  if (matchedBy === undefined) {
    reasons.push(
      hasLists
        ? `@${login} does not match the configured authors, organizations or teams`
        : `@${login} has author association ${association}, which is not allowed`,
    );
  }

  return {
    allowed: reasons.length === 0,
    reasons,
    repository,
    number: pull.number,
    actor: login,
    association,
    fork,
    dependabot,
    ...(matchedBy === undefined ? {} : { matchedBy }),
  };
}

/** Throws ACCESS_DENIED with the decision reasons when access is denied. */
export function assertAccess(decision: AccessDecision): void {
  if (decision.allowed) return;
  throw new AssayError({
    code: "ACCESS_DENIED",
    message: `Review access denied for @${decision.actor} on #${decision.number}: ${decision.reasons.join("; ")}`,
    details: decision.reasons,
  });
}
