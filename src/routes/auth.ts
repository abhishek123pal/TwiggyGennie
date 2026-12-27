import { Router } from "express";
import { z } from "zod";
import { requireDualChannelAuth } from "../lib/auth.js";
import { getProfile, login, signup, updateProfile } from "../services/auth.service.js";

export const authRouter = Router();

const dietSchema = z.enum(["veg", "jain", "eggetarian", "nonveg"]);
const profileSchema = z.object({
  diet: dietSchema,
  allergens: z.array(z.string()).default([]),
  city: z.string().trim().min(1),
  budget: z.number().int().nonnegative(),
});

authRouter.post("/signup", async (request, response) => {
  const parsed = z.object({
    email: z.string().email(),
    password: z.string().min(8),
    diet: dietSchema,
    allergens: z.array(z.string()).default([]),
    city: z.string().trim().min(1),
    budget: z.number().int().nonnegative(),
  }).safeParse(request.body);
  if (!parsed.success) {
    response.status(400).json({ error: "VALIDATION_ERROR", issues: parsed.error.issues });
    return;
  }

  try {
    const result = await signup(parsed.data);
    response.cookie("authToken", result.token, {
      httpOnly: true,
      sameSite: "lax",
      secure: true,
      maxAge: 24 * 60 * 60 * 1000,
      path: "/",
    });
    response.status(201).json({ token: result.token, userId: result.user.id });
  } catch (error) {
    const status = error instanceof Error && error.message === "EMAIL_IN_USE" ? 409 : 500;
    response.status(status).json({ error: error instanceof Error ? error.message : "INTERNAL_ERROR" });
  }
});

authRouter.post("/login", async (request, response) => {
  const parsed = z.object({
    email: z.string().email(),
    password: z.string().min(1),
  }).safeParse(request.body);
  if (!parsed.success) {
    response.status(400).json({ error: "VALIDATION_ERROR" });
    return;
  }

  try {
    const result = await login(parsed.data.email, parsed.data.password);
    response.cookie("authToken", result.token, {
      httpOnly: true,
      sameSite: "lax",
      secure: true,
      maxAge: 24 * 60 * 60 * 1000,
      path: "/",
    });
    response.json({ token: result.token, userId: result.user.id });
  } catch {
    response.status(401).json({ error: "INVALID_CREDENTIALS" });
  }
});

export const profileRouter = Router();

profileRouter.get("/", requireDualChannelAuth, async (request, response) => {
  const user = await getProfile(request.authUser!.id);
  response.json({
    userId: user.id,
    diet: user.diet,
    allergens: user.allergens,
    city: user.city,
    budget: user.budget,
  });
});

profileRouter.patch("/", requireDualChannelAuth, async (request, response) => {
  const parsed = profileSchema.partial().safeParse(request.body);
  if (!parsed.success) {
    response.status(400).json({ error: "VALIDATION_ERROR", issues: parsed.error.issues });
    return;
  }
  const user = await updateProfile(request.authUser!.id, parsed.data);
  response.json({
    userId: user.id,
    diet: user.diet,
    allergens: user.allergens,
    city: user.city,
    budget: user.budget,
  });
});
