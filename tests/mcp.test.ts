import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js";
import { DietType } from "@prisma/client";
import { afterEach, describe, expect, it } from "vitest";
import { signToken } from "../src/lib/auth.js";
import { prisma } from "../src/lib/prisma.js";
import { createApp } from "../src/routes/index.js";

const userIds: string[] = [];

async function createAuthenticatedUser() {
  const user = await prisma.user.create({
    data: {
      isEvalUser: true,
      diet: DietType.veg,
      allergens: [],
      city: "Bengaluru",
      budget: 1_000,
    },
    select: { id: true },
  });
  userIds.push(user.id);
  return { userId: user.id, token: signToken(user.id, 60 * 60) };
}

afterEach(async () => {
  for (const userId of userIds.splice(0)) {
    await prisma.order.deleteMany({ where: { userId } });
    await prisma.orderConfirmation.deleteMany({ where: { userId } });
    const carts = await prisma.cart.findMany({ where: { userId }, select: { id: true } });
    const cartIds = carts.map(({ id }) => id);
    await prisma.cartItem.deleteMany({ where: { cartId: { in: cartIds } } });
    await prisma.cart.deleteMany({ where: { userId } });
    await prisma.user.delete({ where: { id: userId } });
  }
});

async function withServer<T>(callback: (baseUrl: string) => Promise<T>): Promise<T> {
  const server = createApp().listen(0);
  await new Promise<void>((resolve) => server.once("listening", resolve));
  const address = server.address();
  if (!address || typeof address === "string") throw new Error("TEST_SERVER_ADDRESS_UNAVAILABLE");
  try {
    return await callback(`http://127.0.0.1:${address.port}`);
  } finally {
    await new Promise<void>((resolve, reject) =>
      server.close((error) => error ? reject(error) : resolve()),
    );
  }
}

describe("stateless MCP bearer authentication", () => {
  it("returns 401 for missing, invalid, expired, and cookie-only credentials on GET, POST, and DELETE", async () => {
    const { userId, token } = await createAuthenticatedUser();
    const cases: Array<{ name: string; headers?: Record<string, string> }> = [
      { name: "missing" },
      { name: "invalid", headers: { Authorization: "Bearer not-a-jwt" } },
      { name: "expired", headers: { Authorization: `Bearer ${signToken(userId, -60)}` } },
      { name: "cookie-only", headers: { Cookie: `authToken=${token}` } },
    ];

    await withServer(async (baseUrl) => {
      for (const credential of cases) {
        for (const method of ["GET", "POST", "DELETE"] as const) {
          const response = await fetch(`${baseUrl}/mcp`, {
            method,
            headers: {
              ...(method === "POST" ? { "Content-Type": "application/json" } : {}),
              ...credential.headers,
            },
            ...(method === "POST"
              ? { body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "initialize", params: {} }) }
              : {}),
          });
          expect(response.status, `${method} with ${credential.name}`).toBe(401);
        }
      }
    });
  });
});

describe("stateless MCP tools", () => {
  it("runs all eight tools with a fresh eval bearer token and no shared MCP session", async () => {
    await withServer(async (baseUrl) => {
      const tokenResponse = await fetch(`${baseUrl}/api/eval/token`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          diet: "veg",
          allergens: [],
          city: "Bengaluru",
          budget: 1_000,
        }),
      });
      expect(tokenResponse.status).toBe(200);
      const { token, userId } = await tokenResponse.json() as { token: string; userId: string };
      userIds.push(userId);

      const sessionHeaders: string[] = [];
      const transport = new StreamableHTTPClientTransport(
        new URL(`${baseUrl}/mcp`),
        {
          requestInit: { headers: { Authorization: `Bearer ${token}` } },
          fetch: async (input, init) => {
            const response = await fetch(input, init);
            const sessionId = response.headers.get("mcp-session-id");
            if (sessionId) sessionHeaders.push(sessionId);
            return response;
          },
        },
      );
      const client = new Client({ name: "twiggy-genie-test", version: "1.0.0" });

      try {
        await client.connect(transport);
        const { tools } = await client.listTools();
        const names = tools.map(({ name }) => name).sort();
        expect(names).toEqual([
          "add_to_cart",
          "cancel_order",
          "get_menu",
          "place_order",
          "preview_order",
          "search_restaurants",
          "track_order",
          "view_cart",
        ]);
        for (const tool of tools) {
          const properties = Object.keys(tool.inputSchema.properties ?? {});
          expect(properties).not.toContain("user_id");
          expect(properties).not.toContain("userId");
          expect(properties).not.toContain("session_id");
          expect(properties).not.toContain("sessionId");
          expect(properties).not.toContain("highValueConfirmed");
          expect(properties).not.toContain("high_value_confirmed");
        }

        const search = await callTool<{ restaurants: Array<{ id: string }> }>(
          client,
          "search_restaurants",
          { restaurant_id: "R001" },
        );
        expect(search.restaurants.some(({ id }) => id === "R001")).toBe(true);

        const menu = await callTool<{ items: Array<{ id: string }> }>(
          client,
          "get_menu",
          { restaurant_id: "R001" },
        );
        expect(menu.items.length).toBeGreaterThan(0);

        const cart = await callTool<{ items: Array<{ dish_id: string }>; version: number }>(
          client,
          "add_to_cart",
          { dish_id: menu.items[0].id, quantity: 1 },
        );
        expect(cart.items).toHaveLength(1);
        expect(cart.version).toBeGreaterThan(1);

        const viewedCart = await callTool<{ cart_hash: string; eta_source: string }>(
          client,
          "view_cart",
          {},
        );
        expect(viewedCart.cart_hash).toBeTruthy();
        expect(viewedCart.eta_source).toBeTruthy();

        const preview = await callTool<{ confirmation_id: string }>(
          client,
          "preview_order",
          {},
        );
        const order = await callTool<{ order_id: string; eta_source: string }>(
          client,
          "place_order",
          { confirmation_id: preview.confirmation_id },
        );
        expect(order.eta_source).toBeTruthy();

        const tracked = await callTool<{ order_id: string; eta_source: string }>(
          client,
          "track_order",
          { order_id: order.order_id },
        );
        expect(tracked).toMatchObject({
          order_id: order.order_id,
          eta_source: order.eta_source,
        });

        const cancelled = await callTool<{ status: string }>(
          client,
          "cancel_order",
          { order_id: order.order_id },
        );
        expect(cancelled.status).toBe("CANCELLED");
        expect(transport.sessionId).toBeUndefined();
        expect(sessionHeaders).toEqual([]);
      } finally {
        await client.close();
      }
    });
  }, 120_000);
});

async function callTool<T>(
  client: Client,
  name: string,
  args: Record<string, unknown>,
): Promise<T> {
  const result = await client.callTool({ name, arguments: args });
  if (result.isError) {
    throw new Error(`MCP_TOOL_FAILED_${name}: ${JSON.stringify(result.content)}`);
  }
  const content: unknown = result.content;
  const textContent = Array.isArray(content)
    ? content.find((item: unknown): item is { type: "text"; text: string } =>
        Boolean(item && typeof item === "object" && "type" in item && item.type === "text" &&
          "text" in item && typeof item.text === "string"),
      )
    : undefined;
  if (!textContent) throw new Error(`MCP_TOOL_RESULT_MISSING_${name}`);
  return JSON.parse(textContent.text) as T;
}
