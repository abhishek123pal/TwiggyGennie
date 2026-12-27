import express, { NextFunction, Request, Response, Router } from "express";
import { StreamableHTTPServerTransport } from "@modelcontextprotocol/sdk/server/streamableHttp.js";
import { AuthUser, verifyToken } from "../lib/auth.js";
import { prisma } from "../lib/prisma.js";
import { createTwiggyMcpServer } from "./tools.js";

declare global {
  namespace Express {
    interface Request {
      mcpUser?: AuthUser;
    }
  }
}

async function requireMcpBearer(
  request: Request,
  response: Response,
  next: NextFunction,
): Promise<void> {
  const match = /^Bearer\s+(\S+)$/i.exec(request.get("authorization") ?? "");
  if (!match) {
    response.status(401).json({ error: "Unauthorized" });
    return;
  }

  let userId: string;
  try {
    userId = verifyToken(match[1]).sub;
  } catch {
    response.status(401).json({ error: "Unauthorized" });
    return;
  }

  const user = await prisma.user.findUnique({ where: { id: userId } });
  if (!user) {
    response.status(401).json({ error: "Unauthorized" });
    return;
  }
  request.mcpUser = {
    id: user.id,
    diet: user.diet,
    allergens: user.allergens,
    city: user.city,
    budget: user.budget,
  };
  next();
}

export function createMcpRouter(): Router {
  const router = Router();
  router.all(
    "/mcp",
    requireMcpBearer,
    express.json({ limit: "1mb" }),
    async (request, response) => {
      const mcpServer = createTwiggyMcpServer(request.mcpUser!);
      const transport = new StreamableHTTPServerTransport({
        sessionIdGenerator: undefined,
        enableJsonResponse: true,
      });

      try {
        await mcpServer.connect(transport);
        await transport.handleRequest(request, response, request.body);
      } catch (error) {
        console.error("MCP request failed", error);
        if (!response.headersSent) {
          response.status(500).json({ error: "MCP_REQUEST_FAILED" });
        } else {
          response.end();
        }
      } finally {
        await transport.close();
        await mcpServer.close();
      }
    },
  );
  return router;
}
