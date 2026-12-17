import { describe, expect, it } from "vitest";
import { assayConfigSchema } from "../src/config/config.js";
import { resolveReviewActor } from "../src/github/actor.js";

function config() {
  return assayConfigSchema.parse({
    version: 1,
    model: { provider: "test", model: "test-model" },
    github: { apiUrl: "https://api.github.test", tokenEnv: "GH_TOKEN" },
  });
}

function fakeFetch(status: number, body: unknown): { fetch: typeof fetch; calls: string[] } {
  const calls: string[] = [];
  const fetchImpl = async (input: string | URL | Request): Promise<Response> => {
    const url = input instanceof URL ? input.toString() : input instanceof Request ? input.url : input;
    calls.push(`${new URL(url).pathname}`);
    return new Response(JSON.stringify(body), {
      status,
      headers: { "content-type": "application/json" },
    });
  };
  return { fetch: fetchImpl as typeof fetch, calls };
}

describe("resolveReviewActor", () => {
  it("returns the token user's login from GET /user", async () => {
    const stub = fakeFetch(200, { login: "octocat", id: 1 });
    const actor = await resolveReviewActor({
      config: config(),
      env: { GH_TOKEN: "ghp_user_token" },
      fetch: stub.fetch,
    });
    expect(actor).toBe("octocat");
    expect(stub.calls).toEqual(["/user"]);
  });

  it("returns undefined for installation tokens that cannot read /user", async () => {
    const stub = fakeFetch(403, { message: "Resource not accessible by integration" });
    const actor = await resolveReviewActor({
      config: config(),
      env: { GH_TOKEN: "ghs_installation_token" },
      fetch: stub.fetch,
    });
    expect(actor).toBeUndefined();
    expect(stub.calls).toEqual(["/user"]);
  });

  it("returns undefined without a token or when the response is unusable", async () => {
    const stub = fakeFetch(200, { login: "octocat" });
    expect(
      await resolveReviewActor({ config: config(), env: {}, fetch: stub.fetch }),
    ).toBeUndefined();
    expect(stub.calls).toEqual([]);

    const notFound = fakeFetch(404, { message: "Not Found" });
    expect(
      await resolveReviewActor({
        config: config(),
        env: { GH_TOKEN: "ghp_user_token" },
        fetch: notFound.fetch,
      }),
    ).toBeUndefined();

    const malformed = fakeFetch(200, { id: 1 });
    expect(
      await resolveReviewActor({
        config: config(),
        env: { GH_TOKEN: "ghp_user_token" },
        fetch: malformed.fetch,
      }),
    ).toBeUndefined();

    const failing = (async () => {
      throw new Error("network down");
    }) as unknown as typeof fetch;
    expect(
      await resolveReviewActor({
        config: config(),
        env: { GH_TOKEN: "ghp_user_token" },
        fetch: failing,
      }),
    ).toBeUndefined();
  });
});
