import type { Context } from "hono";
import { HTTPException } from "hono/http-exception";

export async function readJsonObject(c: Context) {
  const body = await c.req.json().catch((error: unknown) => {
    if (error instanceof SyntaxError) return null;
    throw error;
  });

  if (body === null || typeof body !== "object" || Array.isArray(body)) {
    throw new HTTPException(400, {
      res: c.json({ error: "validation_error", message: "Expected a JSON object" }, 400),
    });
  }
  return body;
}
