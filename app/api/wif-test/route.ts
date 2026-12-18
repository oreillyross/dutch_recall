// TEMPORARY: verifies Workload Identity Federation on production. Delete after the Console wizard turns green.
// Guarded like /api/insight (rate limit + access-code session) so it can't be used to spend credits.
// To test: unlock the app in your browser first, then open /api/wif-test in the same browser.
import { generateText } from "ai";
import { anthropicProvider, usesFederation } from "@/lib/anthropic-auth";
import { accessAllowed, clientIp, rateLimit } from "@/lib/guard";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

export async function GET(req: Request) {
  const wait = rateLimit(clientIp(req));
  if (wait !== null) return Response.json({ error: "Too many requests" }, { status: 429, headers: { "retry-after": String(wait) } });
  if (!accessAllowed(req)) return Response.json({ error: "Access code missing or incorrect." }, { status: 401 });

  const { text } = await generateText({
    model: anthropicProvider()("claude-haiku-5-5"),
    maxOutputTokens: 50,
    prompt: "Say hello",
  });
  return Response.json({ federation: usesFederation(), text });
}
