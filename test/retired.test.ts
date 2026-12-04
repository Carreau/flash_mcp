import { describe, expect, it } from "vitest";
import { retiredEndpoint } from "../src/retired";

describe("switched-off language endpoints", () => {
  const post = (body: object) =>
    retiredEndpoint(
      new Request("http://localhost/mcp/ja", { method: "POST", body: JSON.stringify(body) }),
      "/mcp/ja",
      "u",
      "http://localhost/mcp",
    );

  it("answers a call with where to go instead", async () => {
    const res = await post({ jsonrpc: "2.0", id: 7, method: "tools/call" });
    expect(res.status).toBe(200);
    const r = await res.json<{ id: number; error: { message: string } }>();
    expect(r.id).toBe(7);
    expect(r.error.message).toContain("add the connector http://localhost/mcp ");
  });

  it("accepts notifications and refuses streams", async () => {
    expect((await post({ jsonrpc: "2.0", method: "notifications/initialized" })).status).toBe(202);
    const get = await retiredEndpoint(new Request("http://localhost/mcp/ja"), "/mcp/ja", "u", "x");
    expect(get.status).toBe(405);
  });
});
