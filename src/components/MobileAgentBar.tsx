"use client";

import { useRef, useState } from "react";
import MicButton from "@/components/MicButton";
import { useAutoGrow } from "@/lib/useAutoGrow";
import ChatSheet from "@/components/ChatSheet";
import { AgentChat as AgentChatState } from "@/lib/useAgentChat";

/**
 * Barre de prompt de l'agenda, fixée juste au-dessus de la barre d'onglets (mobile).
 * Parle au mode courant du hook (Josiane par défaut — c'est elle l'assistante
 * agenda). Les autres agents vivent dans l'onglet « Agents ».
 */
export default function MobileAgentBar({ chat }: { chat: AgentChatState }) {
  const [open, setOpen] = useState(false);
  const barInputRef = useRef<HTMLTextAreaElement>(null);
  const { mic } = chat;
  useAutoGrow(barInputRef, chat.input);

  function submit() {
    if (chat.loading || chat.offline) return;
    mic.finish((text) => {
      if (!text) return;
      chat.send(text);
      setOpen(true);
    });
  }

  // Sans réseau, les agents ne peuvent rien faire : la barre le dit et se
  // désactive. L'agenda, lui, reste modifiable à la main juste au-dessus.
  const offline = chat.offline;

  return (
    <>
      <ChatSheet
        chat={chat}
        open={open}
        onClose={() => setOpen(false)}
        header={{
          title: "Josiane",
          subtitle: "Agenda · ajout · déplacement · retouche",
          color: "#a855f7",
        }}
      />

      {/* Barre fixe, posée au-dessus de la barre d'onglets (masquée quand la feuille est ouverte) */}
      <div
        className={`fixed inset-x-3 z-30 rounded-2xl border border-line bg-surface-muted/95 p-2 shadow-panel backdrop-blur-2xl lg:hidden ${
          open ? "hidden" : ""
        }`}
        style={{ bottom: "calc(3.75rem + env(safe-area-inset-bottom) + 0.5rem)" }}
      >
        {mic.error && (
          <p className="mb-2 px-1 text-[11px] font-medium text-red-500">
            {mic.error}
          </p>
        )}
        {offline && (
          <p className="mb-2 px-1 text-[11px] font-medium text-amber-300">
            Hors ligne — agents indisponibles. L&apos;agenda reste modifiable à
            la main.
          </p>
        )}
        <div className="flex items-end gap-2">
          <MicButton mic={mic} />
          <textarea
            ref={barInputRef}
            value={chat.input}
            onChange={(e) => chat.setInput(e.target.value)}
            onFocus={() => setOpen(true)}
            onKeyDown={(e) => {
              if (e.key === "Enter" && !e.shiftKey) {
                e.preventDefault();
                submit();
              }
            }}
            rows={1}
            disabled={offline}
            placeholder={
              offline ? "Agents indisponibles hors ligne" : "Demander à l'agenda…"
            }
            className="field max-h-32 flex-1 resize-none overflow-y-auto disabled:opacity-60"
          />
          <button
            onClick={submit}
            disabled={offline || chat.loading || mic.busy || (!chat.input.trim() && mic.status !== "recording")}
            className="btn-primary h-10 w-11 px-0 text-base"
            aria-label="Envoyer"
          >
            →
          </button>
        </div>
      </div>
    </>
  );
}
