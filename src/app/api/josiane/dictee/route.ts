import { timingSafeEqual } from "node:crypto";
import { agentTurn } from "../../../../lib/agentTurn";
import { createSession, listSessions } from "../../../../lib/store";
import { provisionalTitle } from "../../../../lib/summary";

export const maxDuration = 300;

function reply(text: string, status = 200) {
  return new Response(text, { status, headers: { "Cache-Control": "no-store" } });
}

export async function POST(req: Request) {
  const token = process.env.JOSIANE_SHORTCUT_TOKEN;
  if (!token || token.length < 32) return reply("Dictée désactivée.", 503);
  const expected = Buffer.from("Bearer " + token);
  const actual = Buffer.from(req.headers.get("authorization") ?? "");
  if (actual.length !== expected.length || !timingSafeEqual(actual, expected)) {
    return reply("Jeton du raccourci invalide.", 401);
  }

  const body = await req.json().catch(() => null);
  const content = typeof body?.text === "string" ? body.text.trim() : "";
  if (!content || content.length > 4000) return reply("Dictée vide ou trop longue.", 400);

  // L'agenda attend une heure locale sans décalage, même si le serveur est en UTC.
  const now = new Intl.DateTimeFormat("sv-SE", {
    timeZone: process.env.GOOGLE_TIMEZONE || "Europe/Paris",
    dateStyle: "short", timeStyle: "medium",
  }).format(new Date()).replace(" ", "T");

  // Sans le champ conversation, les anciens raccourcis attendent du texte brut.
  const conversation = body.conversation;
  if (conversation !== undefined && typeof conversation !== "string") {
    return reply("Identifiant de conversation invalide.", 400);
  }
  const session = conversation === undefined || conversation === "new"
    ? await createSession("josiane", provisionalTitle(content))
    : (await listSessions("josiane")).find(s => s.id === conversation);
  if (!session) return reply("Conversation introuvable. Relance le raccourci.", 404);

  const result = await agentTurn([{ role: "user", content }], {
    mode: "josiane", sessionId: session.id, now,
  });
  if (conversation === undefined) return reply(result.reply);
  return Response.json(
    { conversation: session.id, reply: result.reply },
    { headers: { "Cache-Control": "no-store" } }
  );
}
