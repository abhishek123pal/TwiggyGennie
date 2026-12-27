import { Router } from "express";
import { z } from "zod";
import { requireDualChannelAuth } from "../lib/auth.js";
import { OrderServiceError, confirmHighValue } from "../services/order.service.js";

export const confirmationsRouter = Router();

confirmationsRouter.post(
  "/:id/confirm-high-value",
  requireDualChannelAuth,
  async (request, response) => {
    const parsedId = z.string().min(1).safeParse(request.params.id);
    if (!parsedId.success) {
      response.status(400).json({ error: "VALIDATION_ERROR" });
      return;
    }

    try {
      response.json(await confirmHighValue(parsedId.data, request.authUser!.id));
    } catch (error) {
      if (error instanceof OrderServiceError) {
        response.status(error.status).json({ error: error.code });
        return;
      }
      throw error;
    }
  },
);
