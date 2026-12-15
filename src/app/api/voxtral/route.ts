import { randomUUID } from "node:crypto";
import WebSocket from "ws";

export const runtime = "nodejs";
const model = process.env.VOXTRAL_MODEL?.trim() || "voxtral-mini-transcribe-realtime-3";
const url = "wss://api.mistral.ai/v1/audio/transcriptions/realtime?model=" + encodeURIComponent(model);

// L'agenda tourne dans un seul processus PM2. Chaque flux POST possède
// un identifiant aléatoire pour ses envois audio PUT, sans stockage disque.
const sessions = new Map<string, (pcm: Buffer, end: boolean) => void>();

function billingError(body: string) {
  let code: number;
  try {
    const data = JSON.parse(body);
    code = Number(data.code ?? data.error?.code);
  } catch {
    code = 0;
  }
  const reasons: Record<number, string> = {
    2302: "Paiement échoué. Vérifie la dernière facture.",
    2303: "Budget API épuisé.",
    2308: "Solde de crédits épuisé.",
    2309: "Plafond de dépenses de l’organisation atteint.",
    2310: "Plafond de dépenses de l’espace de travail atteint.",
    2311: "Plafond de dépenses du groupe atteint.",
    2312: "Plafond de dépenses utilisateur atteint.",
    2313: "Plafond de dépenses de la clé API atteint.",
    2314: "L’offre actuelle ne donne pas accès à cette API.",
  };
  return "Mistral (HTTP 402) — " + (reasons[code] ??
    "Vérifie la facturation, les crédits et les plafonds de l’organisation liée à la clé API.");
}

function rejection(code?: number) {
  switch (code) {
    case 401: return "Clé API Mistral refusée.";
    case 403: return "Accès à Voxtral refusé pour cette clé Mistral.";
    case 429: return "Limite Mistral atteinte. Réessaie plus tard.";
    default: return `Connexion à Voxtral refusée (HTTP ${code}). Vérifie le modèle et l’accès Mistral.`;
  }
}

export async function POST(request: Request) {
  if (request.headers.get("x-agenda-dictation") !== "1") {
    return new Response(null, { status: 403 });
  }
  const key = process.env.MISTRAL_API_KEY?.trim();
  if (!key) return new Response(null, { status: 503 });
  const rate = Number(request.headers.get("x-sample-rate"));
  if (!Number.isInteger(rate) || rate < 8000 || rate > 192000) {
    return new Response(null, { status: 400 });
  }

  const id = randomUUID();
  const encoder = new TextEncoder();
  let cancel: () => void;
  const stream = new ReadableStream({
    start(controller) {
      const ws = new WebSocket(url, {
        headers: { Authorization: `Bearer ${key}` },
        handshakeTimeout: 10000,
      });
      let closed = false;
      let ending = false;
      const emit = (event: object) => controller.enqueue(encoder.encode(JSON.stringify(event) + "\n"));
      const timeout = () => finish("Voxtral ne répond pas. Réessaie.");
      let timer = setTimeout(timeout, 15000);

      function finish(error?: string, cancelled = false) {
        if (closed) return;
        closed = true;
        clearTimeout(timer);
        sessions.delete(id);
        request.signal.removeEventListener("abort", cancel);
        ws.terminate();
        if (!cancelled) {
          if (error) emit({ error });
          controller.close();
        }
      }

      cancel = () => finish(undefined, true);
      request.signal.addEventListener("abort", cancel, { once: true });
      ws.on("unexpected-response", (_, response) => {
        if (response.statusCode === 402) {
          let body = "";
          response.setEncoding("utf8");
          response.on("data", (chunk: string) => {
            if (body.length < 8192) body += chunk;
          });
          response.once("end", () => finish(billingError(body)));
          response.once("error", () => finish(billingError("")));
          return;
        }
        response.resume();
        finish(rejection(response.statusCode));
      });
      ws.on("error", () => finish("Le serveur de l’agenda ne peut pas joindre Mistral."));
      ws.on("close", () => finish("Connexion à Voxtral interrompue."));
      ws.on("message", (raw) => {
        if (closed) return;
        try {
          const message = JSON.parse(raw.toString());
          switch (message.type) {
            case "session.created":
              ws.send(JSON.stringify({
                type: "session.update",
                session: { language: "fr", audio_format: { encoding: "pcm_s16le", sample_rate: rate } },
              }));
              break;
            case "session.updated":
              if (sessions.has(id) || ending) break;
              sessions.set(id, (pcm, end) => {
                if (closed || ending) return;
                if (ws.bufferedAmount > 1024 * 1024) return finish("Connexion à Mistral trop lente.");
                clearTimeout(timer);
                timer = setTimeout(timeout, 15000);
                if (pcm.length) {
                  ws.send(JSON.stringify({ type: "input_audio.append", audio: pcm.toString("base64") }));
                }
                if (end) {
                  ending = true;
                  sessions.delete(id);
                  ws.send(JSON.stringify({ type: "input_audio.end" }));
                }
              });
              emit({ id });
              break;
            case "transcription.text.delta":
              if (typeof message.text === "string") emit({ text: message.text });
              break;
            case "transcription.done":
              emit({ done: true });
              finish();
              break;
            case "error":
              finish("Mistral a refusé la transcription. Vérifie le modèle Voxtral configuré.");
          }
        } catch {
          finish("Réponse de Voxtral illisible.");
        }
      });
    },
    cancel() { cancel(); },
  });
  return new Response(stream, {
    headers: {
      "Content-Type": "application/x-ndjson",
      "Cache-Control": "no-store, no-transform",
      "X-Accel-Buffering": "no",
    },
  });
}

export async function PUT(request: Request) {
  const send = sessions.get(request.headers.get("x-agenda-dictation") ?? "");
  if (!send) return new Response(null, { status: 410 });
  const length = Number(request.headers.get("content-length"));
  if (length > 512 * 1024) return new Response(null, { status: 413 });
  const pcm = Buffer.from(await request.arrayBuffer());
  if (pcm.length > 512 * 1024 || pcm.length % 2) return new Response(null, { status: 400 });
  send(pcm, request.headers.get("x-audio-end") === "1");
  return new Response(null, { status: 204 });
}
