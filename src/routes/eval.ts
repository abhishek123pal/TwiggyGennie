import { Router } from "express";
import { z } from "zod";
import { createEvalToken } from "../services/auth.service.js";

export const evalRouter = Router();

evalRouter.post("/token", async (request, response) => {
  const parsed = z.object({
    diet: z.enum(["veg", "jain", "eggetarian", "nonveg"]),
    allergens: z.array(z.string()),
    city: z.string().trim().min(1),
    budget: z.number().int().nonnegative(),
  }).safeParse(request.body);

  if (!parsed.success) {
    response.status(400).json({ error: "VALIDATION_ERROR", issues: parsed.error.issues });
    return;
  }

  const result = await createEvalToken(parsed.data);
  response.json(result);
});
