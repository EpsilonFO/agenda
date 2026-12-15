import { afterEach, expect, it, vi } from "vitest";
import { POST } from "../app/api/voxtral/route";

const request = () => new Request("https://agenda.test/api/voxtral", {
  method: "POST",
  headers: { "x-agenda-dictation": "1" },
});

afterEach(() => {
  vi.unstubAllEnvs();
  vi.unstubAllGlobals();
});

it("signale une clé absente sans appeler Mistral", async () => {
  vi.stubEnv("MISTRAL_API_KEY", "");
  vi.stubGlobal("fetch", vi.fn());
  expect((await POST(request())).status).toBe(503);
  expect(fetch).not.toHaveBeenCalled();
});

it("ne transmet au navigateur que le modèle et le jeton temporaire", async () => {
  vi.stubEnv("MISTRAL_API_KEY", "secret-test");
  const upstream = vi.fn(async () => Response.json({
    client_secret: { value: "rt_test" }, extra: "secret-test",
  }));
  vi.stubGlobal("fetch", upstream);
  const response = await POST(request());
  expect(response.headers.get("cache-control")).toBe("no-store");
  expect(await response.json()).toEqual({ token: "rt_test", model: "voxtral-mini-transcribe-realtime-3" });
  expect(upstream).toHaveBeenCalledWith("https://api.mistral.ai/v1/client/sessions", expect.objectContaining({
    headers: expect.objectContaining({ Authorization: "Bearer secret-test" }),
  }));
});

it("ne renvoie pas le corps d’une erreur de Mistral", async () => {
  vi.stubEnv("MISTRAL_API_KEY", "secret-test");
  vi.stubGlobal("fetch", async () => new Response("secret-test", { status: 401 }));
  const response = await POST(request());
  expect(response.status).toBe(502);
  expect(await response.text()).toBe("");
});
