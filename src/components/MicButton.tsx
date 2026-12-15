"use client";

import type { useDictation } from "@/lib/useDictation";

export default function MicButton({ mic }: { mic: ReturnType<typeof useDictation> }) {
  const { status, toggle, busy } = mic;
  const recording = status === "recording";
  const title = {
    idle: "Dicter avec Voxtral",
    connecting: "Connexion à Voxtral… Cliquer pour annuler",
    recording: "Arrêter la dictée",
    finishing: "Fin de la transcription…",
  }[status];

  return (
    <button
      type="button"
      onClick={toggle}
      disabled={status === "finishing"}
      aria-pressed={recording}
      title={title}
      aria-label={title}
      className={`inline-flex h-10 w-10 shrink-0 items-center justify-center rounded-xl border transition-all duration-200 ease-out active:scale-95 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-brand/[0.45] ${
        recording
          ? "animate-mic-pulse border-transparent bg-brand-gradient text-brand-ink shadow-glow-sm"
          : busy
          ? "border-line bg-white/[0.06] text-brand backdrop-blur"
          : "border-line bg-white/[0.06] text-ink-soft shadow-soft backdrop-blur hover:border-line-strong hover:bg-white/[0.12] hover:text-ink"
      }`}
    >
      {busy ? (
        <span className="h-4 w-4 animate-spin-soft rounded-full border-2 border-brand/30 border-t-brand" />
      ) : recording ? (
        // Carré "stop"
        <span className="h-3 w-3 rounded-[3px] bg-brand-ink" />
      ) : (
        <MicIcon />
      )}
    </button>
  );
}

function MicIcon() {
  return (
    <svg
      width="17"
      height="17"
      viewBox="0 0 24 24"
      fill="none"
      stroke="currentColor"
      strokeWidth="2"
      strokeLinecap="round"
      strokeLinejoin="round"
      aria-hidden
    >
      <path d="M12 2a3 3 0 0 0-3 3v7a3 3 0 0 0 6 0V5a3 3 0 0 0-3-3z" />
      <path d="M19 10v2a7 7 0 0 1-14 0v-2" />
      <line x1="12" y1="19" x2="12" y2="22" />
    </svg>
  );
}
