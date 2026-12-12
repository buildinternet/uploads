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

describe("withWorkspaceRouting: repo collaborators", () => {
  const tool = {
    name: "put",
    description: "",
    inputSchema: { type: "object" as const, properties: { repo: { type: "string" } } },
    handler: async () => ({ content: [{ type: "text" as const, text: "default" }] }),
  } as unknown as McpTool;
  const noRepoTool = {
    ...tool,
    name: "usage",
    inputSchema: { type: "object" as const, properties: {} },
  } as unknown as McpTool;

  function wrap(opts: {
    choices?: string[];
    collaborator: (repo: string) => Promise<string | null>;
    linkedTo?: (name: string, repo: string) => Promise<boolean>;
  }) {
    const sessions: { name: string; repo?: string }[] = [];
    const tools = withWorkspaceRouting([tool, noRepoTool], {
      defaultName: "a",
      choices: opts.choices,
      linkedTo: opts.linkedTo ?? (async () => false),
      collaboratorWorkspace: opts.collaborator,
      policyFor: async (name, repo) => {
        sessions.push({ name, repo });
        return {};
      },
      toolsFor: (_policy, name) => [
        {
          ...tool,
          handler: async () => ({ content: [{ type: "text" as const, text: name }] }),
        } as unknown as McpTool,
      ],
    });
    return { put: tools[0]!, usage: tools[1]!, sessions };
  }

  const text = (result: unknown) => (result as { content: { text: string }[] }).content[0]!.text;

  it("moves a single-workspace user's call to the repo's collaborator workspace", async () => {
    const { put, sessions } = wrap({ collaborator: async () => "oss" });
    expect(text(await put.handler({ repo: "oss/site" }, {} as never))).toBe("oss");
    expect(sessions).toEqual([{ name: "oss", repo: "oss/site" }]);
  });

  it("adds no workspace argument without choices, and leaves tools without a repo alone", () => {
    const { put, usage } = wrap({ collaborator: async () => "oss" });
    expect(Object.keys((put.inputSchema as { properties: object }).properties)).toEqual(["repo"]);
    expect(usage).toBe(noRepoTool);
  });

  it("keeps the call home when the repo has no collaborator workspace", async () => {
    const { put } = wrap({ collaborator: async () => null });
    expect(text(await put.handler({ repo: "acme/web" }, {} as never))).toBe("default");
  });

  it("prefers a workspace the user belongs to over a collaborator lookup", async () => {
    let asked = false;
    const { put } = wrap({
      choices: ["a", "b"],
      linkedTo: async (name) => name === "b",
      collaborator: async () => {
        asked = true;
        return "oss";
      },
    });
    expect(text(await put.handler({ repo: "acme/web" }, {} as never))).toBe("b");
    expect(asked).toBe(false);
  });

  it("accepts the collaborator workspace when the call names it", async () => {
    const { put } = wrap({ choices: ["a", "b"], collaborator: async () => "oss" });
    expect(text(await put.handler({ repo: "oss/site", workspace: "oss" }, {} as never))).toBe(
      "oss",
    );
    await expect(
      put.handler({ repo: "oss/site", workspace: "elsewhere" }, {} as never),
    ).rejects.toThrow(/not a member of workspace "elsewhere"/);
  });

  it("stops rather than guess when the collaborator lookup fails", async () => {
    const { put } = wrap({
      collaborator: async () => {
        throw new Error("503");
      },
    });
    await expect(put.handler({ repo: "oss/site" }, {} as never)).rejects.toThrow(
      /couldn't check which workspace oss\/site is linked to/,
    );
  });

  it("keeps tools the collaborator grant doesn't cover in the user's own workspace", async () => {
    let asked = false;
    const tools = withWorkspaceRouting([tool, { ...tool, name: "feed_create" } as McpTool], {
      defaultName: "a",
      choices: undefined,
      linkedTo: async () => false,
      collaboratorWorkspace: async () => {
        asked = true;
        return "oss";
      },
      collaboratorTools: new Set(["put"]),
      policyFor: async () => ({}),
      toolsFor: () => [],
    });
    expect(tools[1]!.name).toBe("feed_create");
    expect(text(await tools[1]!.handler({ repo: "oss/site" }, {} as never))).toBe("default");
    expect(asked).toBe(false);
  });
});
