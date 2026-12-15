"use client";

import { useEffect, useRef, useState } from "react";

type Status = "idle" | "connecting" | "recording" | "finishing";
type Session = { stop: (submit?: (text: string) => void) => void; cancel: () => void };

export function useDictation(input: string, setInput: (text: string) => void, mode: string) {
  const [status, setStatus] = useState<Status>("idle");
  const [error, setError] = useState("");
  const active = useRef<Session | null>(null);
  const draft = useRef(input);
  draft.current = input;

  useEffect(() => () => active.current?.cancel(), [mode]);

  async function start() {
    setError("");
    if (!navigator.mediaDevices?.getUserMedia || !window.AudioWorkletNode) {
      setError("Micro indisponible. Ouvre l’agenda en HTTPS dans un navigateur récent.");
      return;
    }
    setStatus("connecting");
    const controller = new AbortController();
    let context: AudioContext | undefined;
    let stream: MediaStream | undefined;
    let socket: WebSocket | undefined;
    let processor: AudioWorkletNode | undefined;
    let submit: ((text: string) => void) | undefined;
    let first = true;
    let ending = false;
    const timeout = () => close("Voxtral ne répond pas. Réessaie.");
    let timer = window.setTimeout(timeout, 30000);

    function releaseAudio() {
      stream?.getTracks().forEach((track) => track.stop());
      processor?.port.close();
      void context?.close();
      context = undefined;
    }

    function close(message = "") {
      if (controller.signal.aborted) return;
      controller.abort();
      active.current = null;
      clearTimeout(timer);
      releaseAudio();
      socket?.close();
      setStatus("idle");
      setError(message);
    }

    active.current = {
      cancel: () => close(),
      stop(callback) {
        if (ending || !processor) return;
        ending = true;
        submit = callback;
        setStatus("finishing");
        timer = window.setTimeout(timeout, 10000);
        processor.port.postMessage("flush");
      },
    };

    try {
      context = new AudioContext();
      await context.resume();
      if (controller.signal.aborted) return;
      stream = await navigator.mediaDevices.getUserMedia({ audio: { channelCount: 1 } });
      if (controller.signal.aborted) return releaseAudio();
      stream.getAudioTracks()[0].onended = () => close("Micro déconnecté.");
      const [response] = await Promise.all([
        fetch("/api/voxtral", {
          method: "POST",
          headers: { "x-agenda-dictation": "1" },
          signal: controller.signal,
        }),
        context.audioWorklet.addModule("/voxtral-pcm.js"),
      ]);
      if (response.status === 503) return close("Clé Mistral non configurée sur le serveur.");
      if (!response.ok) return close("Connexion à Mistral impossible. Vérifie la clé API.");
      const { token, model } = await response.json();
      if (controller.signal.aborted) return;
      const audio = context;
      const source = audio.createMediaStreamSource(stream);
      const ws = new WebSocket(
        `wss://api.mistral.ai/v1/audio/transcriptions/realtime?model=${encodeURIComponent(model)}`,
        ["realtime", token]
      );
      socket = ws;
      ws.onclose = ws.onerror = () => close("Connexion à Voxtral interrompue.");
      ws.onmessage = (event) => {
        if (controller.signal.aborted) return;
        try {
          const message = JSON.parse(event.data);
          switch (message.type) {
            case "session.created":
              ws.send(JSON.stringify({
                type: "session.update",
                session: {
                  language: "fr",
                  audio_format: { encoding: "pcm_s16le", sample_rate: audio.sampleRate },
                },
              }));
              break;
            case "session.updated": {
              if (processor) break;
              clearTimeout(timer);
              processor = new AudioWorkletNode(audio, "voxtral-pcm");
              processor.port.onmessage = ({ data }) => {
                if (ws.readyState !== WebSocket.OPEN) return;
                if (data === null) {
                  releaseAudio();
                  ws.send(JSON.stringify({ type: "input_audio.end" }));
                  return;
                }
                if (ws.bufferedAmount > 1024 * 1024) return close("Connexion trop lente pour la dictée.");
                const chunk = btoa(String.fromCharCode(...new Uint8Array(data)));
                ws.send(JSON.stringify({ type: "input_audio.append", audio: chunk }));
              };
              source.connect(processor).connect(audio.destination);
              setStatus("recording");
              break;
            }
            case "transcription.text.delta":
              if (message.text) {
                const space = first && /\S$/.test(draft.current) && /^\S/.test(message.text);
                draft.current += (space ? " " : "") + message.text;
                first = false;
                setInput(draft.current);
              }
              break;
            case "transcription.done":
              close();
              submit?.(draft.current.trim());
              break;
            case "error":
              close("Voxtral n’a pas pu transcrire la dictée.");
          }
        } catch {
          close("Erreur pendant la dictée Voxtral.");
        }
      };
    } catch (reason) {
      close(reason instanceof DOMException && reason.name === "NotAllowedError"
        ? "Autorise l’accès au microphone pour dicter."
        : "Impossible de démarrer la dictée. Vérifie le micro et la connexion.");
    }
  }

  function toggle() {
    if (!active.current) void start();
    else if (status === "recording") active.current.stop();
    else if (status === "connecting") active.current.cancel();
  }

  function finish(send: (text: string) => void) {
    if (active.current) active.current.stop(send);
    else send(draft.current.trim());
  }

  return {
    status, error, toggle, finish,
    busy: status === "connecting" || status === "finishing",
    cancel: () => active.current?.cancel(),
  };
}
