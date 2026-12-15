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
          headers: { "x-agenda-dictation": "1", "x-sample-rate": String(context.sampleRate) },
          signal: controller.signal,
        }),
        context.audioWorklet.addModule("/voxtral-pcm.js"),
      ]);
      if (response.status === 503) return close("Clé Mistral non configurée sur le serveur.");
      if (!response.ok) return close("Connexion à Mistral impossible. Vérifie la clé API.");
      if (!response.body || controller.signal.aborted) return close("Flux Voxtral indisponible.");
      const audio = context;
      const source = audio.createMediaStreamSource(stream);

      function begin(id: string) {
        clearTimeout(timer);
        processor = new AudioWorkletNode(audio, "voxtral-pcm");
        // Une seule requête en vol garantit l’ordre des échantillons, même
        // sur mobile. Les blocs accumulés repartent ensemble au prochain PUT.
        let pending: ArrayBuffer[] = [];
        let sending = false;
        let flushed = false;
        async function upload() {
          if (sending || controller.signal.aborted) return;
          sending = true;
          try {
            while (pending.length || flushed) {
              const end = flushed;
              const body = new Blob(pending);
              pending = [];
              const result = await fetch("/api/voxtral", {
                method: "PUT",
                headers: { "x-agenda-dictation": id, "x-audio-end": end ? "1" : "0" },
                body,
                signal: controller.signal,
              });
              if (!result.ok) return close("Session de dictée interrompue. Réessaie.");
              if (end) break;
            }
          } catch {
            close("Connexion à l’agenda interrompue.");
          } finally {
            sending = false;
          }
        }
        processor.port.onmessage = ({ data }) => {
          if (data === null) {
            flushed = true;
            releaseAudio();
          } else {
            pending.push(data);
            if (pending.length > 16) return close("Connexion trop lente pour la dictée.");
          }
          void upload();
        };
        source.connect(processor).connect(audio.destination);
        setStatus("recording");
      }

      const reader = response.body.pipeThrough(new TextDecoderStream()).getReader();
      let buffer = "";
      while (!controller.signal.aborted) {
        const { value, done } = await reader.read();
        if (done) return close("Connexion à Voxtral interrompue.");
        const lines = (buffer + value).split("\n");
        buffer = lines.pop() ?? "";
        for (const line of lines) {
          if (controller.signal.aborted) return;
          const message = JSON.parse(line);
          if (message.error) return close(message.error);
          if (message.id && !processor) begin(message.id);
          if (message.text) {
            const space = first && /\S$/.test(draft.current) && /^\S/.test(message.text);
            draft.current += (space ? " " : "") + message.text;
            first = false;
            setInput(draft.current);
          }
          if (message.done) {
            close();
            submit?.(draft.current.trim());
            return;
          }
        }
      }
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
