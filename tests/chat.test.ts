import { createServer, IncomingMessage, Server, ServerResponse } from "node:http";
import { DietType } from "@prisma/client";
import { afterEach, describe, expect, it } from "vitest";
import { signToken } from "../src/lib/auth.js";
import { prisma } from "../src/lib/prisma.js";
import { createApp } from "../src/routes/index.js";
import {
  acquireChatLease,
  releaseChatLease,
  resolveChatThread,
} from "../src/services/chat.service.js";

const userIds: string[] = [];
const previousEnv = {
  apiKey: process.env.LLM_API_KEY,
  baseUrl: process.env.LLM_BASE_URL,
  model: process.env.LLM_MODEL,
};

async function createUser() {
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
  return { id: user.id, token: signToken(user.id, 60 * 60) };
}

async function listen(server: Server): Promise<number> {
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const address = server.address();
  if (!address || typeof address === "string") throw new Error("TEST_SERVER_ADDRESS_UNAVAILABLE");
  return address.port;
}

async function close(server: Server): Promise<void> {
  await new Promise<void>((resolve, reject) =>
    server.close((error) => error ? reject(error) : resolve()),
  );
}

async function withServers<T>(
  provider: (request: IncomingMessage, response: ServerResponse) => void,
  callback: (apiUrl: string) => Promise<T>,
): Promise<T> {
  const providerServer = createServer(provider);
  const appServer = createServer(createApp());
  const [providerPort, appPort] = await Promise.all([
    listen(providerServer),
    listen(appServer),
  ]);

  process.env.LLM_API_KEY = "test-provider-key";
  process.env.LLM_BASE_URL = `http://127.0.0.1:${providerPort}/v1`;
  process.env.LLM_MODEL = "gpt-4o-mini";
  try {
    return await callback(`http://127.0.0.1:${appPort}`);
  } finally {
    if (previousEnv.apiKey === undefined) delete process.env.LLM_API_KEY;
    else process.env.LLM_API_KEY = previousEnv.apiKey;
    if (previousEnv.baseUrl === undefined) delete process.env.LLM_BASE_URL;
    else process.env.LLM_BASE_URL = previousEnv.baseUrl;
    if (previousEnv.model === undefined) delete process.env.LLM_MODEL;
    else process.env.LLM_MODEL = previousEnv.model;
    await close(appServer);
    await close(providerServer);
  }
}

function providerSse(
  request: IncomingMessage,
  response: ServerResponse,
  payloads: unknown[],
): void {
  response.writeHead(200, {
    "Content-Type": "text/event-stream",
    Connection: "keep-alive",
  });
  for (const payload of payloads) {
    response.write(`data: ${JSON.stringify(payload)}\n\n`);
  }
  response.write("data: [DONE]\n\n");
  response.end();
  void request;
}

function usage(promptTokens: number, completionTokens: number) {
  return {
    choices: [],
    usage: {
      prompt_tokens: promptTokens,
      completion_tokens: completionTokens,
      prompt_tokens_details: { cached_tokens: 2 },
    },
  };
}

afterEach(async () => {
  for (const userId of userIds.splice(0)) {
    await prisma.chatMessage.deleteMany({ where: { thread: { userId } } });
    await prisma.chatThread.deleteMany({ where: { userId } });
    await prisma.order.deleteMany({ where: { userId } });
    await prisma.orderConfirmation.deleteMany({ where: { userId } });
    const carts = await prisma.cart.findMany({ where: { userId }, select: { id: true } });
    const cartIds = carts.map(({ id }) => id);
    await prisma.cartItem.deleteMany({ where: { cartId: { in: cartIds } } });
    await prisma.cart.deleteMany({ where: { userId } });
    await prisma.user.delete({ where: { id: userId } });
  }
});

describe("database-backed chat turns", () => {
  it("streams text and shared service tool calls, persists the turn, and supplies exact token usage", async () => {
    const user = await createUser();
    const requestBodies: Array<Record<string, unknown>> = [];
    let providerCall = 0;
    const provider = (request: IncomingMessage, response: ServerResponse) => {
      let body = "";
      request.setEncoding("utf8");
      request.on("data", (chunk: string) => { body += chunk; });
      request.on("end", () => {
        requestBodies.push(JSON.parse(body) as Record<string, unknown>);
        providerCall += 1;
        if (providerCall === 1) {
          providerSse(request, response, [
            {
              choices: [{
                index: 0,
                delta: {
                  tool_calls: [{
                    id: "call-menu",
                    type: "function",
                    extra_content: { google: { thought_signature: "test-signature" } },
                    function: {
                      name: "get_menu",
                      arguments: "{\"restaurant_id\":\"R001\"}",
                    },
                  }],
                },
                finish_reason: null,
              }],
            },
            {
              choices: [{
                index: 0,
                delta: {
                  tool_calls: [{
                    id: "call-menu",
                    extra_content: { google: { thought_signature: "test-signature" } },
                    function: {
                      name: "get_menu",
                      arguments: "{\"restaurant_id\":\"R001\"}",
                    },
                  }],
                },
                finish_reason: null,
              }],
            },
            { choices: [{ index: 0, delta: {}, finish_reason: "stop" }] },
            usage(18, 5),
          ]);
        } else {
          providerSse(request, response, [
            { choices: [{ index: 0, delta: { content: "Here is the menu." }, finish_reason: null }] },
            { choices: [{ index: 0, delta: {}, finish_reason: "stop" }] },
            usage(26, 4),
          ]);
        }
      });
    };

    await withServers(provider, async (apiUrl) => {
      const response = await fetch(`${apiUrl}/api/chat`, {
        method: "POST",
        headers: {
          Authorization: `Bearer ${user.token}`,
          "Content-Type": "application/json",
        },
        body: JSON.stringify({ message: "Show me the menu at R001" }),
      });
      expect(response.status).toBe(200);
      const stream = await response.text();
      expect(stream).toContain("event: text");
      expect(stream).toContain("Here is the menu.");
      expect(stream).toContain("event: tool_call");
      expect(stream).toContain("event: usage");
      expect(stream).toContain("event: done");
      expect(providerCall).toBe(2);

      const firstRequest = requestBodies[0];
      const firstMessages = firstRequest.messages as Array<Record<string, unknown>>;
      expect(firstMessages[0].content).toContain("cart_hash");
      expect((firstRequest.tools as Array<Record<string, unknown>>)).toHaveLength(8);
      const toolSchemas = firstRequest.tools as Array<{
        function: { name: string; parameters: { properties?: Record<string, unknown> } };
      }>;
      expect(toolSchemas.map((tool) => tool.function.name).sort()).toEqual([
        "add_to_cart",
        "cancel_order",
        "get_menu",
        "place_order",
        "preview_order",
        "search_restaurants",
        "track_order",
        "view_cart",
      ]);
      for (const tool of toolSchemas) {
        const properties = Object.keys(tool.function.parameters.properties ?? {});
        expect(properties).not.toContain("user_id");
        expect(properties).not.toContain("highValueConfirmed");
      }

      const secondRequest = requestBodies[1];
      const secondMessages = secondRequest.messages as Array<Record<string, unknown>>;
      const assistantToolCalls = secondMessages.find((message) => message.role === "assistant")
        ?.tool_calls as Array<{ extra_content?: unknown }> | undefined;
      expect(assistantToolCalls?.[0].extra_content).toEqual({
        google: { thought_signature: "test-signature" },
      });
      const toolMessage = secondMessages.find((message) => message.role === "tool");
      expect(toolMessage?.content).toContain("<data>");
      expect(toolMessage?.content).toContain("</data>");

      const meta = stream.match(/event: meta\ndata: (.+)/)?.[1];
      expect(meta).toBeTruthy();
      const threadId = (JSON.parse(meta!) as { thread_id: string }).thread_id;
      const thread = await prisma.chatThread.findUniqueOrThrow({
        where: { id: threadId },
        include: { messages: { orderBy: { createdAt: "asc" } } },
      });
      expect(thread.turnStatus).toBe("IDLE");
      expect(thread.messages.map(({ role }) => role)).toEqual(["user", "assistant"]);
      expect(thread.messages[1].content).toContain("Here is the menu.");
      expect(thread.messages[1].toolTraceJson).toBeTruthy();
    });
  }, 30_000);

  it("stops after ten tool iterations and emits a final text response", async () => {
    const user = await createUser();
    let providerCalls = 0;
    const provider = (request: IncomingMessage, response: ServerResponse) => {
      providerCalls += 1;
      providerSse(request, response, [
        {
          choices: [{
            index: 0,
            delta: {
              tool_calls: [{
                index: 0,
                id: `call-view-${providerCalls}`,
                type: "function",
                function: { name: "view_cart", arguments: "{}" },
              }],
            },
            finish_reason: null,
          }],
        },
        { choices: [{ index: 0, delta: {}, finish_reason: "tool_calls" }] },
        usage(10, 2),
      ]);
    };

    await withServers(provider, async (apiUrl) => {
      const response = await fetch(`${apiUrl}/api/chat`, {
        method: "POST",
        headers: {
          Authorization: `Bearer ${user.token}`,
          "Content-Type": "application/json",
        },
        body: JSON.stringify({ message: "Show my cart" }),
      });
      const stream = await response.text();
      expect(response.status).toBe(200);
      expect(providerCalls).toBe(10);
      expect(stream).toContain("bounded 10-step tool limit");
      expect(stream.match(/event: tool_call/g)).toHaveLength(10);
      expect(stream).toContain("event: done");
    });
  }, 30_000);

  it("rejects concurrent turns, allows stale lease takeover, and prevents an old lease from releasing the new one", async () => {
    const user = await createUser();
    const provider = (_request: IncomingMessage, response: ServerResponse) => {
      providerSse(_request, response, [
        { choices: [{ index: 0, delta: { content: "Done." }, finish_reason: null }] },
        { choices: [{ index: 0, delta: {}, finish_reason: "stop" }] },
        usage(10, 2),
      ]);
    };

    await withServers(provider, async (apiUrl) => {
      const threadId = await resolveChatThread(user.id);
      const firstLease = await acquireChatLease(threadId, user.id);
      expect(firstLease).toBeTruthy();

      const rejected = await fetch(`${apiUrl}/api/chat`, {
        method: "POST",
        headers: {
          Authorization: `Bearer ${user.token}`,
          "Content-Type": "application/json",
        },
        body: JSON.stringify({ thread_id: threadId, message: "Another turn" }),
      });
      expect(rejected.status).toBe(409);
      expect(await rejected.json()).toEqual({ error: "TURN_IN_PROGRESS" });

      await prisma.$executeRaw`
        UPDATE "ChatThread" SET "turnStartedAt" = NOW() - INTERVAL '3 minutes'
        WHERE id = ${threadId}
      `;
      const secondLease = await acquireChatLease(threadId, user.id);
      expect(secondLease).toBeTruthy();
      await releaseChatLease(user.id, firstLease!);
      expect((await prisma.chatThread.findUniqueOrThrow({ where: { id: threadId } })).turnStatus)
        .toBe("STREAMING");
      await releaseChatLease(user.id, secondLease!);
      expect((await prisma.chatThread.findUniqueOrThrow({ where: { id: threadId } })).turnStatus)
        .toBe("IDLE");

      const spoofed = await fetch(`${apiUrl}/api/chat`, {
        method: "POST",
        headers: {
          Authorization: `Bearer ${user.token}`,
          "Content-Type": "application/json",
        },
        body: JSON.stringify({ thread_id: threadId, message: "Hi", userId: "spoofed" }),
      });
      expect(spoofed.status).toBe(400);
    });
  }, 30_000);

  it("does not place an order from a request alone without an explicit confirmation", async () => {
    const user = await createUser();
    let providerCall = 0;
    const provider = (request: IncomingMessage, response: ServerResponse) => {
      providerCall += 1;
      if (providerCall === 1) {
        providerSse(request, response, [
          {
            choices: [{
              index: 0,
              delta: {
                tool_calls: [{
                  index: 0,
                  id: "call-place",
                  type: "function",
                  function: {
                    name: "place_order",
                    arguments: "{\"confirmation_id\":\"unconfirmed\"}",
                  },
                }],
              },
              finish_reason: null,
            }],
          },
          { choices: [{ index: 0, delta: {}, finish_reason: "tool_calls" }] },
          usage(12, 4),
        ]);
      } else {
        providerSse(request, response, [
          { choices: [{ index: 0, delta: { content: "Please review and confirm first." }, finish_reason: null }] },
          { choices: [{ index: 0, delta: {}, finish_reason: "stop" }] },
          usage(20, 6),
        ]);
      }
    };

    await withServers(provider, async (apiUrl) => {
      const response = await fetch(`${apiUrl}/api/chat`, {
        method: "POST",
        headers: {
          Authorization: `Bearer ${user.token}`,
          "Content-Type": "application/json",
        },
        body: JSON.stringify({ message: "Order dinner for me" }),
      });
      expect(response.status).toBe(200);
      const stream = await response.text();
      expect(stream).toContain("USER_CONFIRMATION_REQUIRED");
      expect(await prisma.order.count({ where: { userId: user.id } })).toBe(0);
    });
  }, 30_000);
});
