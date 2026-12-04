import type { Context } from "hono";

export default async (c: Context) => {
  c.header(
    "Set-Cookie",
    "charge_session=; Path=/; HttpOnly; Secure; SameSite=Lax; Max-Age=0"
  );
  return c.json({ ok: true });
};
