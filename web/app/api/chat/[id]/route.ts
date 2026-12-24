// Follows an answer again from where the connection was lost (lib/answer.ts).

import { followStream } from "@/lib/agent";
import { ANSWER_ID } from "@/lib/answer";
import { messages, requestLocale } from "@/lib/i18n";

export const dynamic = "force-dynamic";

export async function GET(req: Request, ctx: { params: Promise<{ id: string }> }): Promise<Response> {
  const { id } = await ctx.params;
  if (!ANSWER_ID.test(id)) return Response.json({ detail: messages(requestLocale(req)).answerNotFound }, { status: 404 });
  const after = Number(new URL(req.url).searchParams.get("after") ?? 0);
  return followStream(req, `/api/chat/${id}?after=${Number.isSafeInteger(after) && after > 0 ? after : 0}`);
}
