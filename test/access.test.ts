import { describe, expect, it } from "vitest";
import { assayConfigSchema } from "../src/config/config.js";
import { AssayError } from "../src/errors.js";
import { assertAccess, evaluateAccess } from "../src/github/access.js";

const sha = (char: string): string => char.repeat(40);

function event(overrides: {
  action?: string;
  private?: boolean;
  login?: string;
  type?: string;
  association?: string;
  fork?: boolean;
} = {}) {
  const login = overrides.login ?? "alice";
  const fork = overrides.fork ?? false;
  const headRepo = fork ? "alice/r" : "o/r";
  return {
    action: overrides.action ?? "opened",
    repository: { full_name: "o/r", private: overrides.private ?? false },
    pull_request: {
      number: 7,
      title: "Improve fetch",
      user: { login, ...(overrides.type === undefined ? {} : { type: overrides.type }) },
      author_association: overrides.association ?? "MEMBER",
      head: {
        sha: sha("b"),
        ref: "feature",
        repo: { full_name: headRepo, fork },
      },
      base: { sha: sha("a"), ref: "main", repo: { full_name: "o/r" } },
    },
  };
}

function config(access: Record<string, unknown> = {}) {
  return assayConfigSchema.parse({
    version: 1,
    model: { provider: "test", model: "test-model" },
    github: { apiUrl: "https://api.github.test", tokenEnv: "GH_TOKEN" },
    access,
  });
}

describe("access policy", () => {
  it("allows same-repository collaborators by default", async () => {
    const decision = await evaluateAccess({ config: config(), event: event() });
    expect(decision.allowed).toBe(true);
    expect(decision.matchedBy).toBe("association:MEMBER");
    expect(() => assertAccess(decision)).not.toThrow();
  });

  it("denies forks, dependabot, disallowed visibility and closed PRs by default", async () => {
    const fork = await evaluateAccess({
      config: config(),
      event: event({ fork: true, association: "NONE" }),
    });
    expect(fork.allowed).toBe(false);
    expect(fork.reasons.join(" ")).toContain("fork pull requests");
    expect(() => assertAccess(fork)).toThrow(AssayError);

    const bot = await evaluateAccess({
      config: config(),
      event: event({ login: "dependabot[bot]", type: "Bot", association: "NONE" }),
    });
    expect(bot.allowed).toBe(false);
    expect(bot.reasons.join(" ")).toContain("Dependabot");

    const privateDenied = await evaluateAccess({
      config: config({ privateRepositories: false }),
      event: event({ private: true }),
    });
    expect(privateDenied.allowed).toBe(false);
    expect(privateDenied.reasons.join(" ")).toContain("private repositories");

    const closed = await evaluateAccess({
      config: config(),
      event: event({ action: "closed" }),
    });
    expect(closed.allowed).toBe(false);
    expect(closed.reasons.join(" ")).toContain("closed");
  });

  it("allows configured forks and Dependabot when enabled", async () => {
    const fork = await evaluateAccess({
      config: config({ forkPullRequests: true }),
      event: event({ fork: true, association: "MEMBER" }),
    });
    expect(fork.allowed).toBe(true);

    const bot = await evaluateAccess({
      config: config({ dependabot: true }),
      event: event({ login: "dependabot[bot]", type: "Bot", association: "NONE" }),
    });
    expect(bot.allowed).toBe(true);
    expect(bot.matchedBy).toBe("dependabot");
  });

  it("treats configured identity lists as a strict allowlist", async () => {
    const settings = config({
      authors: ["Alice"],
      allowedAssociations: ["OWNER", "MEMBER"],
    });
    expect(
      (await evaluateAccess({
        config: settings,
        event: event({ login: "alice", association: "NONE" }),
      })).allowed,
    ).toBe(true);

    const denied = await evaluateAccess({
      config: settings,
      event: event({ login: "bob", association: "MEMBER" }),
    });
    expect(denied.allowed).toBe(false);
    expect(denied.reasons.join(" ")).toContain("does not match");
  });

  it("checks organization and team membership through GitHub", async () => {
    const calls: string[] = [];
    const fetchImpl = async (
      input: string | URL | Request,
    ): Promise<Response> => {
      const url = new URL(input instanceof URL ? input.toString() : String(input));
      calls.push(url.pathname);
      if (url.pathname === "/orgs/acme/members/alice") {
        return new Response(null, { status: 204 });
      }
      if (url.pathname === "/orgs/acme/members/bob") {
        return new Response("{}", { status: 404 });
      }
      if (url.pathname === "/orgs/acme/teams/reviewers/memberships/bob") {
        return new Response(JSON.stringify({ state: "active" }), { status: 200 });
      }
      return new Response("{}", { status: 404 });
    };
    const settings = config({ organizations: ["acme"], teams: ["acme/reviewers"] });

    const member = await evaluateAccess({
      config: settings,
      event: event({ login: "alice", association: "NONE" }),
      env: { GH_TOKEN: "ghp_test" },
      fetch: fetchImpl as typeof fetch,
    });
    expect(member.allowed).toBe(true);
    expect(member.matchedBy).toBe("organization:acme");

    const team = await evaluateAccess({
      config: settings,
      event: event({ login: "bob", association: "NONE" }),
      env: { GH_TOKEN: "ghp_test" },
      fetch: fetchImpl as typeof fetch,
    });
    expect(team.allowed).toBe(true);
    expect(team.matchedBy).toBe("team:acme/reviewers");
    expect(calls).toContain("/orgs/acme/members/alice");
    expect(calls).toContain("/orgs/acme/teams/reviewers/memberships/bob");
  });

  it("fails closed with a clear error when membership cannot be checked", async () => {
    const settings = config({ organizations: ["acme"] });
    await expect(
      evaluateAccess({
        config: settings,
        event: event({ login: "alice", association: "NONE" }),
        env: {},
      }),
    ).rejects.toMatchObject({
      code: "PERMISSION_DENIED",
      message: expect.stringContaining("GH_TOKEN"),
    });

    const deniedFetch = async (): Promise<Response> =>
      new Response(JSON.stringify({ message: "forbidden" }), { status: 403 });
    await expect(
      evaluateAccess({
        config: settings,
        event: event({ login: "alice", association: "NONE" }),
        env: { GH_TOKEN: "ghp_test" },
        fetch: deniedFetch as typeof fetch,
      }),
    ).rejects.toMatchObject({
      code: "PERMISSION_DENIED",
      message: expect.stringContaining("read:org"),
    });
  });

  it("denies when an allowed list matches nobody", async () => {
    const fetchImpl = async (): Promise<Response> => new Response("{}", { status: 404 });
    const decision = await evaluateAccess({
      config: config({ organizations: ["acme"] }),
      event: event({ login: "carol", association: "NONE" }),
      env: { GH_TOKEN: "ghp_test" },
      fetch: fetchImpl as typeof fetch,
    });
    expect(decision.allowed).toBe(false);
    expect(decision.reasons.join(" ")).toContain("does not match");
  });
});
