import { compare, hash } from "bcryptjs";
import { NextFunction, Request, Response } from "express";
import jwt, { JwtPayload, SignOptions } from "jsonwebtoken";
import { JWT_SECRET } from "../config/env.js";
import { prisma } from "./prisma.js";

export type AuthUser = {
  id: string;
  diet: "veg" | "jain" | "eggetarian" | "nonveg";
  allergens: string[];
  city: string;
  budget: number;
};

declare global {
  namespace Express {
    interface Request {
      authUser?: AuthUser;
    }
  }
}

export async function hashPassword(password: string): Promise<string> {
  return hash(password, 12);
}

export async function verifyPassword(password: string, passwordHash: string): Promise<boolean> {
  return compare(password, passwordHash);
}

export function signToken(userId: string, expiresInSeconds: number): string {
  return jwt.sign({ sub: userId }, JWT_SECRET, { expiresIn: expiresInSeconds } as SignOptions);
}

export function verifyToken(token: string): JwtPayload & { sub: string } {
  const payload = jwt.verify(token, JWT_SECRET);
  if (typeof payload === "string" || typeof payload.sub !== "string") {
    throw new Error("INVALID_TOKEN");
  }
  return payload as JwtPayload & { sub: string };
}

async function loadUser(request: Request): Promise<AuthUser | null> {
  if (!request.authUser) return null;
  const user = await prisma.user.findUnique({ where: { id: request.authUser.id } });
  if (!user) return null;
  return {
    id: user.id,
    diet: user.diet,
    allergens: user.allergens,
    city: user.city,
    budget: user.budget,
  };
}

export async function requireDualChannelAuth(
  request: Request,
  response: Response,
  next: NextFunction,
): Promise<void> {
  let token: string | undefined;
  const authorization = request.headers.authorization;
  if (authorization?.startsWith("Bearer ")) {
    token = authorization.slice(7).trim();
  } else if (typeof request.cookies?.authToken === "string") {
    token = request.cookies.authToken;
  }

  if (!token) {
    response.status(401).json({ error: "UNAUTHORIZED" });
    return;
  }

  try {
    const payload = verifyToken(token);
    const user = await prisma.user.findUnique({ where: { id: payload.sub } });
    if (!user) {
      response.status(401).json({ error: "UNAUTHORIZED" });
      return;
    }
    request.authUser = {
      id: user.id,
      diet: user.diet,
      allergens: user.allergens,
      city: user.city,
      budget: user.budget,
    };
    next();
  } catch {
    response.status(401).json({ error: "UNAUTHORIZED" });
  }
}

export async function requireBearerAuth(
  request: Request,
  response: Response,
  next: NextFunction,
): Promise<void> {
  const authorization = request.headers.authorization;
  if (!authorization?.startsWith("Bearer ")) {
    response.status(401).json({ error: "UNAUTHORIZED" });
    return;
  }

  try {
    const payload = verifyToken(authorization.slice(7).trim());
    const user = await prisma.user.findUnique({ where: { id: payload.sub } });
    if (!user) {
      response.status(401).json({ error: "UNAUTHORIZED" });
      return;
    }
    request.authUser = {
      id: user.id,
      diet: user.diet,
      allergens: user.allergens,
      city: user.city,
      budget: user.budget,
    };
    next();
  } catch {
    response.status(401).json({ error: "UNAUTHORIZED" });
  }
}

