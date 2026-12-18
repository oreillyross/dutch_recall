// TEMPORARY: verifies Workload Identity Federation on production. Delete after the Console wizard turns green,
// since anyone who finds this route can spend credits.
import { generateText } from "ai";
import { anthropicProvider, usesFederation } from "@/lib/anthropic-auth";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

export async function GET() {
  const { text } = await generateText({
    model: anthropicProvider()("claude-haiku-5-5"),
    maxOutputTokens: 50,
    prompt: "Say hello",
  });
  return Response.json({ federation: usesFederation(), text });
}
