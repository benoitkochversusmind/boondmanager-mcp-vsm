import { describe, it, expect, vi, beforeEach } from "vitest";
import type { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { registerOpportunityTools } from "./opportunities.js";
import * as boondClient from "../services/boond-client.js";
import * as dictionary from "../services/dictionary.js";

function createMockServer() {
  return {
    registerTool: vi.fn(),
  } as unknown as McpServer;
}

/** setting.tool fixture: C# = id 1, React = id 2. */
const DICT_PAYLOAD = {
  data: {
    setting: {
      tool: [
        { id: 1, value: "C#", isEnabled: true },
        { id: 2, value: "React", isEnabled: true },
      ],
    },
  },
};
function mockDictionary() {
  vi.spyOn(dictionary, "getDictionary").mockResolvedValue({
    payload: DICT_PAYLOAD,
    fetchedAt: 0,
    language: "fr",
  } as never);
}

type UpdateHandler = (p: Record<string, unknown>) => Promise<{ isError?: boolean; content: { text: string }[] }>;

describe("registerOpportunityTools", () => {
  let server: McpServer;

  beforeEach(() => {
    server = createMockServer();
  });

  it("should register CRUD tools + 5 tab tools = 10 total", () => {
    registerOpportunityTools(server);
    expect(server.registerTool).toHaveBeenCalledTimes(10);
  });

  it("should register all CRUD tools", () => {
    registerOpportunityTools(server);
    const names = vi.mocked(server.registerTool).mock.calls.map((c) => c[0]);
    expect(names).toContain("boond_opportunities_search");
    expect(names).toContain("boond_opportunities_get");
    expect(names).toContain("boond_opportunities_create");
    expect(names).toContain("boond_opportunities_update");
    expect(names).toContain("boond_opportunities_delete");
  });

  it("should register all 5 tab tools", () => {
    registerOpportunityTools(server);
    const names = vi.mocked(server.registerTool).mock.calls.map((c) => c[0]);
    expect(names).toContain("boond_opportunities_information");
    expect(names).toContain("boond_opportunities_actions");
    expect(names).toContain("boond_opportunities_positionings");
    expect(names).toContain("boond_opportunities_projects");
    expect(names).toContain("boond_opportunities_simulation");
  });

  it("should register tab tools as readOnly and non-destructive", () => {
    registerOpportunityTools(server);
    const tabCalls = vi
      .mocked(server.registerTool)
      .mock.calls.filter(
        (c) =>
          typeof c[0] === "string" &&
          [
            "boond_opportunities_information",
            "boond_opportunities_actions",
            "boond_opportunities_positionings",
            "boond_opportunities_projects",
            "boond_opportunities_simulation",
          ].includes(c[0] as string)
      );

    expect(tabCalls).toHaveLength(5);
    for (const call of tabCalls) {
      const [, metadata] = call;
      expect(metadata.annotations?.readOnlyHint).toBe(true);
      expect(metadata.annotations?.destructiveHint).toBe(false);
    }
  });

  it("update sends mainManager/agency/pole as relationships via PUT /opportunities/{id}/information", async () => {
    const api = vi.spyOn(boondClient, "apiRequest").mockResolvedValue({ data: { id: "77" } } as never);
    registerOpportunityTools(server);
    const handler = vi
      .mocked(server.registerTool)
      .mock.calls.find((c) => c[0] === "boond_opportunities_update")![2] as (
      p: Record<string, unknown>
    ) => Promise<unknown>;
    await handler({ id: "77", title: "Besoin X", mainManager: "42", agency: "5", pole: "3" });
    const put = api.mock.calls.find((c) => c[1] === "PUT");
    expect(put![0]).toBe("/opportunities/77/information"); // base PATCH = 405 → routed via /information
    const body = put![2] as { data: { attributes: Record<string, unknown>; relationships: Record<string, unknown> } };
    expect(body.data.relationships).toEqual({
      mainManager: { data: { id: "42", type: "resource" } },
      agency: { data: { id: "5", type: "agency" } },
      pole: { data: { id: "3", type: "pole" } },
    });
    // Title flows through as the API attribute `title` (not `name`).
    expect(body.data.attributes).toMatchObject({ title: "Besoin X" });
    expect(body.data.attributes).not.toHaveProperty("name");
    expect(body.data.attributes).not.toHaveProperty("pole");
  });

  function createHandler() {
    registerOpportunityTools(server);
    return vi.mocked(server.registerTool).mock.calls.find((c) => c[0] === "boond_opportunities_create")![2] as (
      p: Record<string, unknown>
    ) => Promise<unknown>;
  }

  it("create sends title + description as the API attributes `title`/`description` (not name/note)", async () => {
    const api = vi.spyOn(boondClient, "apiRequest").mockResolvedValue({ data: { id: "88" } } as never);
    const handler = createHandler();
    await handler({ title: "Nouveau besoin", description: "Contexte du besoin", companyId: "12", contactId: "34" });
    const post = api.mock.calls.find((c) => c[1] === "POST");
    expect(post![0]).toBe("/opportunities");
    const body = post![2] as { data: { attributes: Record<string, unknown>; relationships: Record<string, unknown> } };
    expect(body.data.attributes).toMatchObject({ title: "Nouveau besoin", description: "Contexte du besoin" });
    expect(body.data.attributes).not.toHaveProperty("name");
    expect(body.data.attributes).not.toHaveProperty("note");
    // company + contact provided together → both relationships sent.
    expect(body.data.relationships).toEqual({
      company: { data: { id: "12", type: "company" } },
      contact: { data: { id: "34", type: "contact" } },
    });
  });

  it("create rejects a half-filled company/contact link before calling the API (error 1029 guard)", async () => {
    const api = vi.spyOn(boondClient, "apiRequest").mockResolvedValue({ data: { id: "88" } } as never);
    const handler = createHandler();
    api.mockClear(); // isolate from other tests sharing the module-level spy
    await expect(handler({ title: "X", companyId: "12" })).rejects.toThrow(/ensemble/);
    await expect(handler({ title: "X", contactId: "34" })).rejects.toThrow(/ensemble/);
    expect(api).not.toHaveBeenCalled();
  });

  // ---- Tools on a besoin (Évolution 1) -------------------------------------

  function updateHandler(): UpdateHandler {
    registerOpportunityTools(server);
    return vi
      .mocked(server.registerTool)
      .mock.calls.find((c) => c[0] === "boond_opportunities_update")![2] as UpdateHandler;
  }

  /** apiRequest mock: GET /information returns `existing` tools; PUT echoes its body. */
  function mockApi(existing: unknown[]) {
    const api = vi.spyOn(boondClient, "apiRequest");
    api.mockReset();
    api.mockImplementation(async (path, method, body) => {
      if (method === "GET") return { data: { id: "4736", attributes: { tools: existing } } } as never;
      const sent = (body as { data?: { attributes?: Record<string, unknown> } })?.data?.attributes ?? {};
      return { data: { id: "4736", attributes: sent } } as never;
    });
    return api;
  }

  it("merge: unions the besoin's existing tools, fresh level wins (read-modify-write via /information)", async () => {
    mockDictionary();
    const api = mockApi([{ tool: "1", level: 1 }]); // C# already at level 1
    const handler = updateHandler();
    await handler({ id: "4736", tools: ["React|3", "C#|4"] }); // default mode = merge
    const put = api.mock.calls.find((c) => c[1] === "PUT");
    expect(put![0]).toBe("/opportunities/4736/information");
    const tools = (put![2] as { data: { attributes: { tools: unknown[] } } }).data.attributes.tools;
    expect(tools).toContainEqual({ tool: "1", level: 4 }); // fresh level overrides existing C#
    expect(tools).toContainEqual({ tool: "2", level: 3 }); // React added
    expect(tools).toHaveLength(2);
  });

  it("replace: the provided list replaces the whole besoin tools list", async () => {
    mockDictionary();
    const api = mockApi([{ tool: "1", level: 1 }]);
    const handler = updateHandler();
    await handler({ id: "4736", tools: ["React|2"], toolsMode: "replace" });
    const put = api.mock.calls.find((c) => c[1] === "PUT");
    const tools = (put![2] as { data: { attributes: { tools: unknown[] } } }).data.attributes.tools;
    expect(tools).toEqual([{ tool: "2", level: 2 }]);
  });

  it("blocks on an unresolved tool label — no write (Snowflake absent du dictionnaire)", async () => {
    mockDictionary();
    const api = mockApi([]);
    const handler = updateHandler();
    const res = await handler({ id: "4736", tools: ["Snowflake|4"] });
    expect(res.isError).toBe(true);
    expect(res.content[0].text).toContain("Snowflake");
    expect(api.mock.calls.some((c) => c[1] === "PUT")).toBe(false);
  });

  it("blocks on a level outside 0–5 — no write", async () => {
    mockDictionary();
    const api = mockApi([]);
    const handler = updateHandler();
    const res = await handler({ id: "4736", tools: ["React|7"] });
    expect(res.isError).toBe(true);
    expect(api.mock.calls.some((c) => c[1] === "PUT")).toBe(false);
  });

  it("without `tools`, a title-only update sends no tools attribute and reads nothing", async () => {
    const api = mockApi([{ tool: "1", level: 1 }]);
    const handler = updateHandler();
    await handler({ id: "4736", title: "Nouveau titre" });
    const put = api.mock.calls.find((c) => c[1] === "PUT");
    const attrs = (put![2] as { data: { attributes: Record<string, unknown> } }).data.attributes;
    expect(attrs).toMatchObject({ title: "Nouveau titre" });
    expect(attrs).not.toHaveProperty("tools");
    expect(api.mock.calls.some((c) => c[1] === "GET")).toBe(false); // no read-modify-write when tools absent
  });

  it("get (no tab) appends the labeled tools block", async () => {
    mockDictionary();
    vi.spyOn(boondClient, "fetchEntityWithInformation").mockResolvedValue({
      data: { id: "4736", attributes: { tools: [{ tool: "2", level: 3 }] } },
    } as never);
    registerOpportunityTools(server);
    const getHandler = vi
      .mocked(server.registerTool)
      .mock.calls.find((c) => c[0] === "boond_opportunities_get")![2] as (
      p: Record<string, unknown>
    ) => Promise<{ content: { text: string }[] }>;
    const res = await getHandler({ id: "4736" });
    expect(res.content[0].text).toContain("Outils attendus (1)");
    expect(res.content[0].text).toContain("React (2)");
  });
});
