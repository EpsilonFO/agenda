import { z } from "zod";
import { eventTemplates } from "@/lib/store";
import { CATEGORIES } from "@/lib/eventTemplates";

export const dynamic = "force-dynamic";

const schema = z.object({
  title: z.string().trim().min(1).max(120),
  category: z.enum(CATEGORIES),
  durationMin: z.number().int().min(1).max(1440),
});

export async function GET() {
  return Response.json(await eventTemplates.list());
}

export async function POST(request: Request) {
  const result = schema.safeParse(await request.json().catch(() => null));
  if (!result.success) return new Response(null, { status: 400 });
  return Response.json(await eventTemplates.create(result.data), { status: 201 });
}

export async function DELETE(request: Request) {
  const id = new URL(request.url).searchParams.get("id");
  if (!id) return new Response(null, { status: 400 });
  return new Response(null, { status: await eventTemplates.remove(id) ? 204 : 404 });
}
