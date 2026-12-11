import { describe, expect, it } from "vitest";
import type { McpTool } from "@buildinternet/uploads/mcp";
import { chooseWorkspace, repoFromArgs, withWorkspaceRouting } from "../src/workspace-routing";

describe("chooseWorkspace", () => {
  const choices = ["aw-labs", "rr"];

  it("uses the repo's workspace when the user belongs to it", () => {
    expect(chooseWorkspace({ defaultName: "aw-labs", choices, repoWorkspace: "rr" })).toBe("rr");
  });

  it("keeps the default for a repo bound to a workspace the user isn't in, or unbound", () => {
    expect(chooseWorkspace({ defaultName: "aw-labs", choices, repoWorkspace: "acme" })).toBe(
      "aw-labs",
    );
    expect(chooseWorkspace({ defaultName: "aw-labs", choices, repoWorkspace: null })).toBe(
      "aw-labs",
    );
  });

  it("lets an explicit workspace win over the repo", () => {
    expect(
      chooseWorkspace({
        defaultName: "aw-labs",
        choices,
        requested: "aw-labs",
        repoWorkspace: "rr",
      }),
    ).toBe("aw-labs");
  });

  it("refuses a workspace outside the choices", () => {
    expect(() => chooseWorkspace({ defaultName: "aw-labs", choices, requested: "acme" })).toThrow(
      /aw-labs, rr/,
    );
  });

  it("pins a credential with no choices", () => {
    expect(
      chooseWorkspace({ defaultName: "aw-labs", choices: undefined, repoWorkspace: "rr" }),
    ).toBe("aw-labs");
    expect(() =>
      chooseWorkspace({ defaultName: "aw-labs", choices: undefined, requested: "rr" }),
    ).toThrow(/only acts in workspace "aw-labs"/);
  });
});

describe("repoFromArgs", () => {
  it("reads repo, or feed_create's github ref or URL", () => {
    expect(repoFromArgs({ repo: "acme/app" })).toBe("acme/app");
    expect(repoFromArgs({ github: "acme/app#12" })).toBe("acme/app");
    expect(repoFromArgs({ github: "https://github.com/acme/app/pull/12" })).toBe("acme/app");
    expect(repoFromArgs({ github: "not a ref" })).toBeNull();
    expect(repoFromArgs({})).toBeNull();
  });
});

describe("withWorkspaceRouting", () => {
  const tool = {
    name: "put",
    description: "",
    inputSchema: { type: "object" as const, properties: { repo: { type: "string" } } },
    handler: async () => ({ content: [{ type: "text" as const, text: "default" }] }),
  } as unknown as McpTool;
  const routed = (name: string) =>
    ({
      ...tool,
      handler: async () => ({ content: [{ type: "text" as const, text: name }] }),
    }) as unknown as McpTool;

  function wrap(linkedTo: (name: string, repo: string) => Promise<boolean>) {
    const [wrapped] = withWorkspaceRouting([tool], {
      defaultName: "a",
      choices: ["a", "b"],
      linkedTo,
      policyFor: async () => ({}),
      toolsFor: (_policy, name) => [routed(name)],
    });
    return wrapped!;
  }

  it("moves a repo's call to the workspace the repo is linked to", async () => {
    const result = await wrap(async (name) => name === "b").handler(
      { repo: "acme/web" },
      {} as never,
    );
    expect(JSON.stringify(result)).toContain('"b"');
  });

  it("stops rather than guess when a repo lookup fails", async () => {
    const put = wrap(async (name) => {
      if (name === "b") throw new Error("403");
      return false;
    });
    await expect(put.handler({ repo: "acme/web" }, {} as never)).rejects.toThrow(
      /couldn't check which workspace acme\/web is linked to/,
    );
  });
});
