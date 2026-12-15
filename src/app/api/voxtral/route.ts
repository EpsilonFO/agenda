const model = "voxtral-mini-transcribe-realtime-3";

export async function POST(request: Request) {
  if (request.headers.get("x-agenda-dictation") !== "1") {
    return new Response(null, { status: 403 });
  }
  const key = process.env.MISTRAL_API_KEY?.trim();
  if (!key) return new Response(null, { status: 503 });

  try {
    const response = await fetch("https://api.mistral.ai/v1/client/sessions", {
      method: "POST",
      headers: { Authorization: `Bearer ${key}`, "Content-Type": "application/json" },
      body: JSON.stringify({ purpose: "realtime", model }),
      cache: "no-store",
      signal: AbortSignal.timeout(10000),
    });
    if (response.ok) {
      const token = (await response.json()).client_secret?.value;
      if (typeof token === "string" && token.startsWith("rt_")) {
        return Response.json({ token, model }, { headers: { "Cache-Control": "no-store" } });
      }
    }
  } catch {
    // Ne jamais relayer les détails de la requête authentifiée au navigateur.
  }
  return new Response(null, { status: 502 });
}
