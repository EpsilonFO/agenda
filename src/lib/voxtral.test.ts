import { EventEmitter } from "node:events";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { POST, PUT } from "../app/api/voxtral/route";

const mock = vi.hoisted(() => ({ connect: vi.fn() }));
vi.mock("ws", () => ({ default: mock.connect }));

const url = "https://agenda.test/api/voxtral";
const request = () => new Request(url, {
  method: "POST",
  headers: { "x-agenda-dictation": "1", "x-sample-rate": "48000" },
});
const socket = Object.assign(new EventEmitter(), { send: vi.fn(), terminate: vi.fn() });

beforeEach(() => {
  vi.stubEnv("MISTRAL_API_KEY", "secret-test");
  mock.connect.mockImplementation(function () { return socket; });
});
afterEach(() => {
  socket.removeAllListeners();
  vi.unstubAllEnvs();
  vi.clearAllMocks();
});

it("signale une clé absente sans appeler Mistral", async () => {
  vi.stubEnv("MISTRAL_API_KEY", "");
  expect((await POST(request())).status).toBe(503);
  expect(mock.connect).not.toHaveBeenCalled();
});

it("transmet le PCM et restitue le texte avant puis après l’arrêt", async () => {
  const response = await POST(request());
  const reader = response.body!.getReader();
  async function read() {
    return JSON.parse(new TextDecoder().decode((await reader.read()).value));
  }
  expect(mock.connect).toHaveBeenCalledWith(expect.stringContaining("wss://api.mistral.ai/"),
    expect.objectContaining({ headers: { Authorization: "Bearer secret-test" } }));
  const emit = (type: string, text?: string) => socket.emit("message", JSON.stringify({ type, text }));
  emit("session.created");
  expect(JSON.parse(socket.send.mock.calls[0][0]).session.audio_format.sample_rate).toBe(48000);
  emit("session.updated");
  const { id } = await read();
  const upload = (end: boolean) => PUT(new Request(url, {
    method: "PUT",
    headers: { "x-agenda-dictation": id, "x-audio-end": end ? "1" : "0" },
    body: end ? null : new Uint8Array([0, 1]),
  }));
  expect((await upload(false)).status).toBe(204);
  expect(JSON.parse(socket.send.mock.calls[1][0])).toEqual({ type: "input_audio.append", audio: "AAE=" });
  emit("transcription.text.delta", "Bonjour");
  expect(await read()).toEqual({ text: "Bonjour" });
  await upload(true);
  expect(JSON.parse(socket.send.mock.calls[2][0]).type).toBe("input_audio.end");
  emit("transcription.text.delta", " Josiane");
  emit("transcription.done");
  expect(await read()).toEqual({ text: " Josiane" });
  expect(await read()).toEqual({ done: true });
  expect((await upload(false)).status).toBe(410);
  expect(socket.terminate).toHaveBeenCalledOnce();
});

it("explique un refus de clé sans transmettre la réponse brute", async () => {
  const response = await POST(request());
  socket.emit("unexpected-response", {}, { statusCode: 401, resume: vi.fn() });
  expect(await response.json()).toEqual({ error: "Clé API Mistral refusée." });
});

it("ferme la connexion quand Firefox annule la lecture", async () => {
  const response = await POST(request());
  await response.body!.cancel();
  expect(socket.terminate).toHaveBeenCalledOnce();
});

it.each([
  ['{"code":2308,"message":"secret-test"}', "Solde de crédits"],
  ['{"error":{"code":"2313"}}', "clé API atteint"],
  ["", "facturation"],
])("explique le refus de facturation Mistral (%s)", async (body, reason) => {
  const response = await POST(request());
  const upstream = Object.assign(new EventEmitter(), { statusCode: 402, setEncoding: vi.fn() });
  socket.emit("unexpected-response", {}, upstream);
  upstream.emit("data", body);
  upstream.emit("end");
  const { error } = await response.json();
  expect(error).toContain("HTTP 402");
  expect(error).toContain(reason);
  expect(error).not.toContain("secret-test");
});
