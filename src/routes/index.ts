import cookieParser from "cookie-parser";
import express from "express";
import { createMcpRouter } from "../mcp/server.js";
import { authRouter, profileRouter } from "./auth.js";
import { cartRouter } from "./cart.js";
import { chatRouter } from "./chat.js";
import { confirmationsRouter } from "./confirmations.js";
import { evalRouter } from "./eval.js";

export function createApp() {
  const app = express();
  app.use(createMcpRouter());
  app.use(express.json({ limit: "1mb" }));
  app.use(cookieParser());
  app.use("/api/auth", authRouter);
  app.use("/api/profile", profileRouter);
  app.use("/api/eval", evalRouter);
  app.use("/api/cart", cartRouter);
  app.use("/api/chat", chatRouter);
  app.use("/api/confirmations", confirmationsRouter);
  return app;
}
