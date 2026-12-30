import { afterEach, expect, it, vi } from "vitest";
import { POST } from "./route";
import { runAgent } from "../../../../lib/agent";
import { appendChatHistory, createSession } from "../../../../lib/store";
import { requestSyncSoon } from "../../../../lib/google/sync";

vi.mock("../../../../lib/agent", () => ({
  runAgent: vi.fn(async () => ({ reply: "Ajouté", changed: true, actions: [] })),
}));
vi.mock("../../../../lib/store", () => ({
  listSessions: vi.fn(async () => [{ id: "s1" }]),
  createSession: vi.fn(async () => ({ id: "s1" })),
  appendChatHistory: vi.fn(),
}));
vi.mock("../../../../lib/summary", () => ({
  provisionalTitle: (text: string) => text,
  buildConversationContext: async () => "",
  maybeSummarize: async () => {},
}));
vi.mock("../../../../lib/google/sync", () => ({ requestSyncSoon: vi.fn() }));

const token = "a".repeat(64);
function send(text: string, key = token, conversation?: string) {
  return POST(new Request("https://agenda.test/api/josiane/dictee", {
    method: "POST",
    headers: { Authorization: "Bearer " + key },
    body: JSON.stringify({ text, conversation, mode: "council", sessionId: "ignored" }),
  }));
}

afterEach(() => {
  vi.unstubAllEnvs();
  vi.clearAllMocks();
  vi.useRealTimers();
});

it("refuse les requêtes sans secret valide ou sans texte avant de créer une session", async () => {
  vi.stubEnv("JOSIANE_SHORTCUT_TOKEN", "");
  expect((await send("test")).status).toBe(503);
  vi.stubEnv("JOSIANE_SHORTCUT_TOKEN", token);
  expect((await send("test", "b".repeat(64))).status).toBe(401);
  expect((await send("  ")).status).toBe(400);
  expect((await send("x".repeat(4001))).status).toBe(400);
  expect(createSession).not.toHaveBeenCalled();
  expect(runAgent).not.toHaveBeenCalled();
});

it("envoie la dictée à Josiane, conserve l'échange et déclenche la synchronisation", async () => {
  vi.stubEnv("JOSIANE_SHORTCUT_TOKEN", token);
  vi.stubEnv("GOOGLE_TIMEZONE", "Europe/Paris");
  vi.useFakeTimers().setSystemTime(new Date("2026-07-14T23:00:00Z"));
  const res = await send(" Natation demain ");
  expect(await res.text()).toBe("Ajouté");
  expect(createSession).toHaveBeenCalledWith("josiane", "Natation demain");
  expect(runAgent).toHaveBeenCalledWith([{ role: "user", content: "Natation demain" }],
    expect.objectContaining({ mode: "josiane", now: "2026-07-15T01:00:00" }));
  expect(appendChatHistory).toHaveBeenCalledTimes(2);
  expect(appendChatHistory).toHaveBeenLastCalledWith("josiane",
    expect.objectContaining({ role: "assistant", content: "Ajouté" }), "s1");
  expect(requestSyncSoon).toHaveBeenCalledOnce();
});

it("réutilise la même session pour Répondre et refuse une session inconnue", async () => {
  vi.stubEnv("JOSIANE_SHORTCUT_TOKEN", token);
  const first = await (await send("Natation demain", token, "new")).json();
  expect(first).toEqual({ conversation: "s1", reply: "Ajouté" });
  const next = await send("Plutôt à 19 h", token, first.conversation);
  expect(await next.json()).toEqual(first);
  expect(appendChatHistory).toHaveBeenNthCalledWith(3, "josiane",
    expect.objectContaining({ role: "user", content: "Plutôt à 19 h" }), "s1");
  expect((await send("Oui", token, "absente")).status).toBe(404);
  expect(createSession).toHaveBeenCalledOnce();
  expect(runAgent).toHaveBeenCalledTimes(2);
});
