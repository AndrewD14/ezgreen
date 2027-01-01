import fastify from "fastify";
import { describe, expect, it } from "vitest";
import {
  boardErrorResult,
  confirmedResult,
  errorEnvelope,
  forbiddenError,
  noReplyResult,
  partialFailureResult,
  unauthorizedError,
  validationError,
  writtenResult,
} from "../src/errors.ts";

describe("standard controller results", () =>
{
  it("uses the standard error envelope", async () =>
  {
    expect(errorEnvelope("validation", "Invalid request")).toEqual({
      error: { code: "validation", message: "Invalid request" },
    });

    const app = fastify();
    app.get("/validation", async (_request, reply) => validationError(reply));
    app.get("/unauthorized", async (_request, reply) => unauthorizedError(reply));
    app.get("/forbidden", async (_request, reply) => forbiddenError(reply));
    try
    {
      expect((await app.inject("/validation")).json()).toEqual({
        error: { code: "validation", message: "Invalid request" },
      });
      expect((await app.inject("/unauthorized")).json()).toEqual({
        error: { code: "unauthorized", message: "Trusted identity is required" },
      });
      expect((await app.inject("/forbidden")).json()).toEqual({
        error: { code: "forbidden", message: "Permission denied" },
      });
    }
    finally
    {
      await app.close();
    }
  });

  it("distinguishes written, confirmed, board-error, no-reply, and partial-failure results", async () =>
  {
    expect(writtenResult()).toEqual({ status: "written", persisted: true });
    expect(confirmedResult({ range: { low: 60, high: 80 } })).toEqual({
      status: "confirmed",
      persisted: true,
      range: { low: 60, high: 80 },
    });

    const app = fastify();
    app.get("/board-error", async (_request, reply) =>
      boardErrorResult(reply, { code: "P007" }, true));
    app.get("/timeout", async (_request, reply) =>
      noReplyResult(reply, "timeout", true));
    app.get("/disconnected", async (_request, reply) =>
      noReplyResult(reply, "disconnected"));
    app.get("/partial", async (_request, reply) =>
      partialFailureResult(reply, "parser", "Board synchronization failed", true));
    try
    {
      expect((await app.inject("/board-error")).json()).toEqual({
        status: "board_error",
        persisted: true,
        boardError: { code: "P007" },
      });
      expect((await app.inject("/timeout")).json()).toEqual({
        status: "no_reply",
        persisted: true,
        reason: "timeout",
      });
      expect((await app.inject("/disconnected")).json()).toEqual({
        status: "no_reply",
        persisted: null,
        reason: "disconnected",
      });
      expect((await app.inject("/partial")).json()).toEqual({
        status: "partial_failure",
        persisted: true,
        error: { code: "parser", message: "Board synchronization failed" },
      });
    }
    finally
    {
      await app.close();
    }
  });
});
