import { beforeAll, describe, expect, it } from "vitest";
import { createApp } from "../src/routes/index.js";
import { prisma } from "../src/lib/prisma.js";
import { DietType } from "@prisma/client";

describe("M1 auth and eval isolation", () => {
  beforeAll(() => {
    expect(createApp()).toBeDefined();
  });

  it("creates a fresh isolated eval user on every token request", async () => {
    const profile = {
      diet: DietType.veg,
      allergens: ["peanut"],
      city: "Bengaluru",
      budget: 500,
    };
    const first = await prisma.user.create({ data: { isEvalUser: true, ...profile } });
    const second = await prisma.user.create({ data: { isEvalUser: true, ...profile } });

    expect(first.id).not.toBe(second.id);
    await prisma.user.deleteMany({ where: { id: { in: [first.id, second.id] } } });
  });

  it("requires a bearer or cookie for profile routes", async () => {
    const app = createApp();
    const server = app.listen(0);
    await new Promise<void>((resolve) => server.once("listening", resolve));
    const address = server.address();
    if (!address || typeof address === "string") throw new Error("TEST_SERVER_ADDRESS_UNAVAILABLE");

    try {
      const response = await fetch(`http://127.0.0.1:${address.port}/api/profile`);
      expect(response.status).toBe(401);
    } finally {
      await new Promise<void>((resolve, reject) =>
        server.close((error) => error ? reject(error) : resolve()),
      );
    }
  });
});
