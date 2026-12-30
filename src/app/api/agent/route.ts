import { NextResponse } from "next/server";
import { agentTurn } from "@/lib/agentTurn";

export const dynamic = "force-dynamic";
// Un Conseil complet (3 émetteurs + Josiane avec re-prompts + Simone) peut être long.
export const maxDuration = 300;

export async function POST(req: Request) {
  const body = await req.json();
  const history = Array.isArray(body.messages) ? body.messages : [];
  if (history.length === 0) {
    return NextResponse.json({ error: "messages requis" }, { status: 400 });
  }

  return NextResponse.json(await agentTurn(history, body));
}
