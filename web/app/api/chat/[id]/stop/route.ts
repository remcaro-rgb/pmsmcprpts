import { relay } from "@/lib/agent";
import { ANSWER_ID } from "@/lib/answer";
import { messages, requestLocale } from "@/lib/i18n";

export const dynamic = "force-dynamic";

/** Ends an answer that is still being written; its question isn't kept. */
export async function POST(req: Request, ctx: { params: Promise<{ id: string }> }): Promise<Response> {
  const { id } = await ctx.params;
  if (!ANSWER_ID.test(id)) return Response.json({ detail: messages(requestLocale(req)).answerNotFound }, { status: 404 });
  return relay(req, `/api/chat/${id}/stop`, "POST");
}
