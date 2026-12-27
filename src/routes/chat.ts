import { Router } from "express";
import { z } from "zod";
import { requireDualChannelAuth } from "../lib/auth.js";
import {
  acquireChatLease,
  ChatServiceError,
  releaseChatLease,
  resolveChatThread,
  runChatTurn,
} from "../services/chat.service.js";

export const chatRouter = Router();

chatRouter.post("/", requireDualChannelAuth, async (request, response) => {
  const parsed = z.object({
    message: z.string().trim().min(1).max(8_000),
    thread_id: z.string().min(1).optional(),
  }).strict().safeParse(request.body);
  if (!parsed.success) {
    response.status(400).json({ error: "VALIDATION_ERROR" });
    return;
  }

  const user = request.authUser!;
  let threadId: string;
  try {
    threadId = await resolveChatThread(user.id, parsed.data.thread_id);
  } catch (error) {
    if (error instanceof ChatServiceError) {
      response.status(error.status).json({ error: error.code });
      return;
    }
    throw error;
  }

  const lease = await acquireChatLease(threadId, user.id);
  if (!lease) {
    response.status(409).json({ error: "TURN_IN_PROGRESS" });
    return;
  }

  const abortController = new AbortController();
  const abortIncompleteRequest = () => {
    if (!request.complete && !response.writableEnded) abortController.abort();
  };
  const abortClosedResponse = () => {
    if (!response.writableEnded) abortController.abort();
  };
  request.on("close", abortIncompleteRequest);
  response.on("close", abortClosedResponse);

  response.status(200);
  response.set({
    "Content-Type": "text/event-stream; charset=utf-8",
    "Cache-Control": "no-cache, no-transform",
    Connection: "keep-alive",
    "X-Accel-Buffering": "no",
  });
  response.flushHeaders();

  const send = (event: string, payload: unknown) => {
    if (response.writableEnded || response.destroyed) return;
    response.write(`event: ${event}\ndata: ${JSON.stringify(payload)}\n\n`);
  };

  send("meta", { thread_id: threadId });
  try {
    await runChatTurn({
      user,
      lease,
      message: parsed.data.message,
      signal: abortController.signal,
      emit: (event) => send(event.type, event.type === "text"
        ? { text: event.text }
        : event),
    });
    send("done", { thread_id: threadId });
  } catch (error) {
    if (!abortController.signal.aborted) {
      const providerFailure = error instanceof Error
        ? /^LLM_REQUEST_FAILED_(\d{3})_([A-Z0-9_]+)(?:_PARAM_([a-zA-Z0-9_.-]+))?$/.exec(error.message)
        : undefined;
      const providerStatus = providerFailure?.[1];
      const cause = error instanceof Error ? error.cause : undefined;
      const upstreamCauseCode = cause && typeof cause === "object" && "code" in cause &&
          typeof cause.code === "string"
        ? cause.code
        : null;
      if (!(error instanceof ChatServiceError)) {
        console.error("Chat turn failed", {
          errorName: error instanceof Error ? error.name : typeof error,
          providerStatus: providerStatus ?? null,
          upstreamCauseCode,
        });
      }
      const code = error instanceof ChatServiceError
        ? error.code
        : providerFailure
          ? `LLM_PROVIDER_HTTP_${providerStatus}_${providerFailure[2]}` +
            (providerFailure[3] ? `_PARAM_${providerFailure[3]}` : "")
          : upstreamCauseCode === "ERR_INVALID_URL"
            ? "LLM_INVALID_BASE_URL"
          : "CHAT_FAILED";
      send("error", { error: code });
    }
  } finally {
    request.off("close", abortIncompleteRequest);
    response.off("close", abortClosedResponse);
    try {
      await releaseChatLease(user.id, lease);
    } catch (error) {
      console.error("Failed to release chat turn lease", error);
    }
    if (!response.writableEnded && !response.destroyed) response.end();
  }
});
