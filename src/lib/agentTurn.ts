import { runAgent } from "./agent";
import { appendChatHistory } from "./store";
import { buildConversationContext, maybeSummarize } from "./summary";
import { requestSyncSoon } from "./google/sync";

import type { ChatMode } from "./agents";

export async function agentTurn(
  history: Parameters<typeof runAgent>[0],
  body: { mode?: ChatMode; sessionId?: string; now?: string }
) {
  const mode: string = body.mode || "agenda";
  const sessionId: string | undefined = body.sessionId || undefined;
  const now = new Date().toISOString();

  // Le Conseil est sans mémoire. Et sans session identifiée on ne persiste ni
  // n'injecte rien non plus : l'historique n'existe que sous "mode:sessionId",
  // jamais sous une clé globale par mode.
  const ephemeral = mode === "council" || !sessionId;

  // Récupère le dernier message utilisateur.
  const lastUser = [...history].reverse().find((m: { role: string }) => m.role === "user");

  // Injecte la mémoire de conversation (session courante) dans le contexte.
  const conversationContext = ephemeral
    ? ""
    : await buildConversationContext(mode, sessionId);

  const result = await runAgent(history, {
    mode: body.mode,
    now: body.now,
    conversationContext,
  });

  // L'agenda a bougé : les copies Google suivent (passage différé, non bloquant).
  if (result.changed) requestSyncSoon();

  if (!ephemeral) {
    // Persiste user + assistant dans l'historique de la session.
    if (lastUser?.content) {
      await appendChatHistory(mode, {
        role: "user",
        content: String(lastUser.content),
        createdAt: now,
      }, sessionId);
    }
    await appendChatHistory(mode, {
      role: "assistant",
      content: result.reply,
      actions: result.actions,
      createdAt: new Date().toISOString(),
    }, sessionId);

    // Résumé automatique si l'historique est trop long (non bloquant).
    maybeSummarize(mode, sessionId).catch(() => {});
  }

  return result;
}
