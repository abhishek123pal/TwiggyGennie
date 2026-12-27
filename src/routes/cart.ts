import { Router } from "express";
import { z } from "zod";
import { requireDualChannelAuth } from "../lib/auth.js";
import { CartError, getCart, removeCartItem } from "../services/cart.service.js";

export const cartRouter = Router();

cartRouter.use(requireDualChannelAuth);

cartRouter.get("/", async (request, response) => {
  response.json(await getCart(request.authUser!.id));
});

cartRouter.delete("/items/:dishId", async (request, response) => {
  const parsed = z.string().min(1).safeParse(request.params.dishId);
  if (!parsed.success) {
    response.status(400).json({ error: "VALIDATION_ERROR" });
    return;
  }
  try {
    response.json(await removeCartItem(request.authUser!, parsed.data));
  } catch (error) {
    if (error instanceof CartError) {
      response.status(error.code === "DISH_NOT_FOUND" ? 404 : 400).json({ error: error.code });
      return;
    }
    throw error;
  }
});
