/**
 * Boucle agent du chat — refonte v2 (PLAN.md).
 *
 * Modes :
 *  - "josiane"  : l'assistante agenda (CRUD complet + retouche du plan) ;
 *  - "council"  : l'hôte du Conseil (structure la demande hebdo, lance le
 *    pipeline src/lib/planner/council.ts, plan auto-appliqué) ;
 *  - "emilien" / "jannik" / "djimo" / "simone" : chats individuels, persona
 *    générée depuis la config + contexte déterministe du jour, lecture seule.
 */

import {
  listEvents,
  getEvent,
  createEvent,
  updateEvent,
  deleteEvent,
  listMemory,
  addMemory,
} from "./store";
import { llmChat, textOf, chatEffort, APIError, ConfigError, ProvidallError } from "./llm";
import type { LlmMessage } from "./llm";
import type { ChatMode } from "./agents";
import { normalizeAttendees, resolveInvite } from "./google/invites";
import { createMeetNow, newMeetRequest } from "./google/meet";
import { listContacts, searchContacts } from "./contacts";
import { normalizeChecklist } from "./checklist";
import {
  parseFlexibleDate,
  datesForWeekday,
  formatFullDate,
  upcomingDaysPreview,
  toLocalIso,
  startOfWeek,
  weekAnchors,
} from "./dates";
import { z } from "zod";
import type { AgentResponse, WeekPlan } from "./types";
import { WeekInputSchema, RetouchOpSchema } from "./planner/contracts";
import {
  runCouncilFromStore,
  replanPlanFromStore,
  listPlanSessionsFromStore,
  applyPlanOpsFromStore,
} from "./planner/council";
import { AgentOutputError } from "./planner/llm";
import { buildDayContext } from "./planner/context";
import { loadLifeConfig } from "./planner/config";
import {
  buildDjimoChatSystem,
  buildEmilienChatSystem,
  buildJannikChatSystem,
  buildSimoneChatSystem,
} from "./planner/prompts";
import type { AgentName } from "./types";
import { commitWeekPlan } from "./commit";

/* ----------------------------- Outils ------------------------------ */

type ToolDef = {
  type: "function";
  function: { name: string; description: string; parameters: Record<string, unknown> };
};

const tools: ToolDef[] = [
  {
    type: "function",
    function: {
      name: "list_events",
      description:
        "Liste TOUS les événements de l'agenda, avec leurs ids. Sert à identifier de quoi parle l'utilisateur et à repérer les créneaux occupés, au-delà de la fenêtre déjà présente dans ton contexte. À appeler plutôt que de poser une question à l'utilisateur.",
      parameters: { type: "object", properties: {}, required: [] },
    },
  },
  {
    type: "function",
    function: {
      name: "resolve_dates",
      description:
        "Calcule des dates exactes de façon fiable. À utiliser DÈS QUE tu dois connaître une date ou un jour de la semaine (ex: 'les prochains mardis'). Ne calcule JAMAIS les dates toi-même.",
      parameters: {
        type: "object",
        properties: {
          weekday: {
            type: "string",
            description:
              "Jour de la semaine en français (lundi, mardi, …). Optionnel.",
          },
          from: {
            type: "string",
            description:
              "Point de départ : 'today', 'tomorrow', 'next week', ou une date YYYY-MM-DD. Défaut: today.",
          },
          until: {
            type: "string",
            description: "Date de fin incluse (YYYY-MM-DD). Optionnel.",
          },
          count: {
            type: "number",
            description: "Nombre de dates voulues si 'until' absent (défaut 8).",
          },
        },
        required: [],
      },
    },
  },
  {
    type: "function",
    function: {
      name: "create_event",
      description: "Crée un nouvel événement ponctuel dans l'agenda.",
      parameters: {
        type: "object",
        properties: {
          title: { type: "string" },
          start: {
            type: "string",
            description: "ISO local sans fuseau, ex: 2026-07-14T09:00:00",
          },
          end: { type: "string", description: "ISO local, ex: 2026-07-14T10:00:00" },
          description: { type: "string" },
          location: { type: "string" },
          category: {
            type: "string",
            description: "travail, jevstral, monumia, sport, perso, loisir, trajet…",
          },
          reminderMin: {
            type: "number",
            description:
              "Préavis de rappel en minutes avant le début (ex: 60 = 1h avant, 15 = 15 min avant). Si absent, utilise les rappels par défaut : 20 min avant, puis 1 min avant. Le rappel d'une minute avant part de toute façon.",
          },
          checklist: {
            type: "array",
            items: { type: "string" },
            description:
              "Choses à faire PENDANT l'événement (« appeler Ismael »), sous forme de cases à cocher portées par l'événement. C'est la bonne réponse à « pendant X, pense à Y » : pas d'événement voisin à créer.",
          },
          attendees: {
            type: "array",
            items: { type: "string" },
            description:
              "Emails des personnes à inviter. Une invitation Google Calendar leur est envoyée automatiquement (nécessite un compte Google connecté dans les réglages). Si l'utilisateur donne un NOM sans email, retrouve l'adresse avec find_contacts avant d'appeler cet outil.",
          },
          visio: {
            type: "boolean",
            description:
              "true pour une visio : un vrai lien Google Meet est créé par Google Calendar et joint à l'événement. Avec des attendees, le lien part dans l'invitation reçue par mail. Le lien créé est rendu dans le résultat (champ meetUri) — donne-le à l'utilisateur.",
          },
        },
        required: ["title", "start", "end"],
      },
    },
  },
  {
    type: "function",
    function: {
      name: "create_recurring_event",
      description:
        "Crée un événement récurrent hebdomadaire (ex: un cours tous les mardis). Les dates sont calculées de façon fiable côté serveur — donne juste le jour, les horaires et la période.",
      parameters: {
        type: "object",
        properties: {
          title: { type: "string" },
          weekday: {
            type: "string",
            description: "Jour en français : lundi, mardi, …",
          },
          startTime: { type: "string", description: "HH:MM, ex: 09:00" },
          endTime: { type: "string", description: "HH:MM, ex: 12:00" },
          from: {
            type: "string",
            description: "Début : 'today' ou YYYY-MM-DD. Défaut: today.",
          },
          until: {
            type: "string",
            description: "Fin incluse : YYYY-MM-DD.",
          },
          location: { type: "string" },
          category: { type: "string" },
        },
        required: ["title", "weekday", "startTime", "endTime", "until"],
      },
    },
  },
  {
    type: "function",
    function: {
      name: "update_event",
      description:
        "Modifie un événement existant. Fournir l'id et uniquement les champs à changer.",
      parameters: {
        type: "object",
        properties: {
          id: { type: "string" },
          title: { type: "string" },
          start: { type: "string" },
          end: { type: "string" },
          description: { type: "string" },
          location: { type: "string" },
          category: { type: "string" },
          reminderMin: {
            type: "number",
            description:
              "Préavis de rappel en minutes avant le début. Passer 0 pour supprimer un rappel personnalisé et revenir au défaut (20 min avant). Le rappel d'une minute avant part de toute façon.",
          },
          checklist: {
            type: "array",
            items: { type: "string" },
            description:
              "REMPLACE la checklist « à faire pendant » de l'événement. Pour ajouter une entrée, reprends d'abord celles déjà présentes (champ checklist de l'événement) et rends la liste complète. Liste vide = plus de checklist.",
          },
          attendees: {
            type: "array",
            items: { type: "string" },
            description:
              "Remplace la liste des invités (emails) : les nouveaux reçoivent une invitation Google Calendar, les retirés une annulation. Liste vide = plus aucun invité.",
          },
          visio: {
            type: "boolean",
            description:
              "true pour ajouter une visio Google Meet à un événement existant (le lien est créé par Google et rendu dans meetUri), false pour la retirer (la conférence est supprimée côté Google aussi).",
          },
        },
        required: ["id"],
      },
    },
  },
  {
    type: "function",
    function: {
      name: "set_reminder",
      description:
        "Définit ou supprime le rappel push d'un événement existant. À utiliser quand l'utilisateur demande d'être notifié X minutes/heures avant un événement précis, ou veut supprimer un rappel.",
      parameters: {
        type: "object",
        properties: {
          id: { type: "string", description: "ID de l'événement." },
          reminderMin: {
            type: "number",
            description:
              "Préavis en minutes (ex: 60 = 1h avant, 30 = 30 min avant). Passer 0 pour supprimer le rappel personnalisé et revenir au défaut global (20 min avant). Le rappel d'une minute avant le début part de toute façon, il ne se règle pas ici.",
          },
        },
        required: ["id", "reminderMin"],
      },
    },
  },
  {
    type: "function",
    function: {
      name: "delete_event",
      description: "Supprime un événement de l'agenda via son id.",
      parameters: {
        type: "object",
        properties: { id: { type: "string" } },
        required: ["id"],
      },
    },
  },
  {
    type: "function",
    function: {
      name: "find_contacts",
      description:
        "Retrouve l'adresse mail de gens avec qui l'utilisateur a DÉJÀ eu une réunion (invitations envoyées depuis l'agenda et invitations reçues). À utiliser dès qu'il nomme quelqu'un sans donner son email (« une visio avec Paul jeudi 14h ») : ne demande son adresse que si la recherche ne donne rien, et demande confirmation si plusieurs personnes correspondent.",
      parameters: {
        type: "object",
        properties: {
          query: {
            type: "string",
            description:
              "Nom, prénom ou fragment d'email. Vide = les contacts vus le plus récemment.",
          },
          limit: { type: "number", description: "Nombre maximum de contacts (défaut 8)." },
        },
        required: [],
      },
    },
  },
  {
    type: "function",
    function: {
      name: "remember",
      description:
        "Enregistre une préférence durable de l'utilisateur (ex: 'pas de réunion avant 9h', 'sport le mardi soir'). À utiliser quand il exprime une préférence récurrente.",
      parameters: {
        type: "object",
        properties: { content: { type: "string" } },
        required: ["content"],
      },
    },
  },
];

/* ------------------ Outils du planificateur (mode council) ----------- */

const councilTools: ToolDef[] = [
  {
    type: "function",
    function: {
      name: "propose_week_plan",
      description:
        "Lance le PLANIFICATEUR DÉTERMINISTE : un solveur place la semaine COMPLÈTE sous contraintes (config de vie) et renvoie une carte. Respecte le statut retourné (proposé ou écrit). Structure la demande de l'utilisateur dans les champs : ne mets dans notes que ce qui ne rentre nulle part ailleurs.",
      parameters: {
        type: "object",
        properties: {
          weekStart: {
            type: "string",
            description:
              "Semaine visée : 'cette semaine', 'semaine prochaine' ou un lundi YYYY-MM-DD. Défaut : cette semaine.",
          },
          notes: { type: "string", description: "Contexte libre résiduel." },
          imprevus: {
            type: "array",
            description:
              "HEURES de travail à caser avant une échéance : TP, projets, urgences. Le solveur choisit quand. Un rendez-vous à jour et heure fixes n'est PAS un imprévu → engagements.",
            items: {
              type: "object",
              properties: {
                label: { type: "string" },
                hoursNeeded: { type: "number" },
                deadline: { type: "string", description: "YYYY-MM-DD" },
                note: { type: "string" },
              },
              required: ["label"],
            },
          },
          sortiesDatees: {
            type: "array",
            description: "Sorties déjà connues (dîner, soirée…).",
            items: {
              type: "object",
              properties: {
                label: { type: "string" },
                withWhom: { type: "string", enum: ["marine", "amis", "autre"] },
                zone: {
                  type: "string",
                  description:
                    "Zone de la sortie (id de zone de la config, ex: paris, orsay). ESSENTIELLE pour les trajets. Marine → Orsay et amis → Paris sont déjà connus ; pour « autre », si l'utilisateur ne l'a pas dite et qu'elle n'est pas évidente, DEMANDE-LA avant de lancer.",
                },
                day: { type: "string", description: "YYYY-MM-DD" },
                start: { type: "string", description: "HH:MM" },
                end: { type: "string", description: "HH:MM" },
              },
              required: ["label"],
            },
          },
          engagements: {
            type: "array",
            description:
              "RENDEZ-VOUS à heure FIXE de la semaine : inscription, rdv médecin, appel, réunion, examen… Dès que l'utilisateur donne un JOUR ET UNE HEURE (« inscription SUAPS mercredi à 13h, 15 min »), c'est ici — jamais dans imprevus (qui sont des HEURES de travail que le solveur case où il veut avant une échéance) ni dans sortiesDatees (soirées, comptées dans la vie perso). Le bloc est posé exactement à l'heure dite.",
            items: {
              type: "object",
              properties: {
                label: { type: "string" },
                day: { type: "string", description: "YYYY-MM-DD" },
                start: { type: "string", description: "HH:MM" },
                end: { type: "string", description: "HH:MM (sinon durationMin)" },
                durationMin: { type: "number", description: "Durée en minutes si end absent (défaut 30)." },
                zone: { type: "string", description: "Zone du rdv (id de zone) s'il est ailleurs que d'habitude." },
                note: { type: "string" },
              },
              required: ["label", "day", "start"],
            },
          },
          indisponibilites: {
            type: "array",
            description:
              "Plages où RIEN ne doit être posé (week-end chez les parents, absence…).",
            items: {
              type: "object",
              properties: {
                day: { type: "string", description: "YYYY-MM-DD" },
                from: { type: "string", description: "HH:MM (défaut: toute la journée)" },
                to: { type: "string", description: "HH:MM" },
                reason: { type: "string" },
              },
              required: ["day"],
            },
          },
          voitureDispo: { type: "boolean", description: "Voiture disponible cette semaine (défaut: oui)." },
          sport: {
            type: "object",
            description:
              "Surcharge sport de la semaine, UNIQUEMENT si l'utilisateur l'a demandée dans ses mots (« pas de natation cette semaine » → exclure ; « je veux 2 footings », « une séance d'escalade » → imposer). Utilise les activityId du système. Sans demande explicite, laisse ABSENT : la rotation normale est déjà connue du solveur.",
            properties: {
              exclure: {
                type: "array",
                items: { type: "string" },
                description: "activityId à ne pas poser cette semaine.",
              },
              imposer: {
                type: "array",
                items: {
                  type: "object",
                  properties: {
                    activityId: { type: "string" },
                    fois: { type: "number", description: "Nombre de séances (défaut 1)." },
                  },
                  required: ["activityId"],
                },
                description: "Séances explicitement demandées (seule voie pour une activité optionnelle).",
              },
            },
          },
          decisions: {
            type: "object",
            description:
              "Choix QUALITATIFS dits explicitement par l'utilisateur, que le solveur honore s'ils sont faisables (sinon il l'explique) : « Delos mardi et jeudi matin » → delos ; « course jeudi matin » → sport ; « le dîner plutôt vendredi » → sorties. UNIQUEMENT ce qu'il a dit — le solveur choisit très bien tout seul le reste.",
            properties: {
              delos: {
                type: "array",
                items: {
                  type: "object",
                  properties: {
                    date: { type: "string", description: "YYYY-MM-DD" },
                    gabarit: { type: "string", enum: ["journee", "matin", "apres-midi"] },
                    modalite: {
                      type: "string",
                      enum: ["presentiel", "distance"],
                      description: "Défaut presentiel. distance = bloc d'heures Delos à distance ce jour-là.",
                    },
                  },
                  required: ["date"],
                },
              },
              sport: {
                type: "array",
                items: {
                  type: "object",
                  properties: {
                    activityId: { type: "string" },
                    date: { type: "string", description: "YYYY-MM-DD" },
                    moment: {
                      type: "string",
                      enum: ["matin", "midi", "fin-apres-midi"],
                      description: "midi = creux de midi, collée au dernier bloc du matin, déjeuner juste après (« avant de manger »).",
                    },
                  },
                  required: ["activityId", "date"],
                },
              },
              sorties: {
                type: "array",
                description: "Pour donner un jour à une sortie de sortiesDatees qui n'en a pas.",
                items: {
                  type: "object",
                  properties: {
                    label: { type: "string", description: "Label EXACT de la sortie." },
                    date: { type: "string", description: "YYYY-MM-DD" },
                    start: { type: "string", description: "HH:MM" },
                  },
                  required: ["label", "date"],
                },
              },
            },
          },
          overrides: {
            type: "object",
            description:
              "⚠️ RÉSERVÉ aux exceptions DEMANDÉES EXPLICITEMENT par l'utilisateur dans SES mots (ex: « Marine est absente cette semaine » → sortiesMarineMin 0 ; « semaine chargée, 2 séances de sport max » → sportSessionsMax 2 ; « 3h de Monumia » → monumiaMinHours 3 ; « pas deux demi-journées Delos le même jour » → delosGroupHalfDays false ; « Delos le week-end ok si besoin » → delosWeekendOk true). Ne DÉDUIS JAMAIS ces valeurs toi-même, ne les remplis pas « pour aider » : les quotas normaux sont déjà connus du solveur. Dans le doute, laisse ABSENT. Le VOLUME Delos est une RÈGLE : aucun override ne le réduit — une semaine empêchée se dit via les indisponibilités.",
            properties: {
              sortiesMarineMin: { type: "number" },
              sportSessionsMax: { type: "number" },
              projectHours: { type: "object", additionalProperties: { type: "number" },
                description: "Volume demandé pour cette semaine par identifiant de projet, par exemple {jevstral: 8}." },
              monumiaMinHours: { type: "number", description: "Heures de Monumia uniquement sur demande, zéro par défaut." },
              monumiaMaxHours: { type: "number", description: "Plafond Monumia de la semaine (« semaine légère »), jamais sous le plancher." },
              delosGroupHalfDays: {
                type: "boolean",
                description: "false = ne pas regrouper 2 demi-journées Delos sur une même journée cette semaine.",
              },
              delosWeekendOk: {
                type: "boolean",
                description: "true = Delos toléré le week-end EN DERNIER RECOURS cette semaine.",
              },
              delosPresentielHalfDays: {
                type: "number",
                description:
                  "MODALITÉ Delos de la semaine : nombre de demi-journées faites SUR PLACE. Le volume total est conservé — ce qui quitte le présentiel repasse automatiquement en heures à distance. « Je fais tout à distance cette semaine » → 0 ; « une seule demi-journée sur place » → 1. C'est la SEULE façon d'exprimer une semaine Delos à distance.",
              },
            },
          },
        },
        required: [],
      },
    },
  },
  {
    type: "function",
    function: {
      name: "list_plan_sessions",
      description:
        "Liste les séances du PLAN d'une semaine avec leur id (ex: sol-7-delos). INDISPENSABLE avant edit_plan_sessions : les événements renvoyés par list_events ne portent pas ces ids. Instantané, aucun coût.",
      parameters: {
        type: "object",
        properties: {
          weekStart: {
            type: "string",
            description:
              "'cette semaine', 'semaine prochaine' ou un lundi YYYY-MM-DD. Défaut : cette semaine.",
          },
        },
        required: [],
      },
    },
  },
  {
    type: "function",
    function: {
      name: "edit_plan_sessions",
      description:
        "Applique des modifications PRÉCISES au plan de la semaine, instantanément et sans solveur. À utiliser dès que tu sais DÉJÀ quelle séance toucher ET son créneau exact — c'est le cas normal d'un « déplace X à mardi 14h », « supprime la séance de jeudi », « ajoute 2h de Monumia mercredi 9h ». Récupère les ids via list_plan_sessions d'abord. RIEN NE BLOQUE : la modification est TOUJOURS appliquée, même si elle casse une règle de vie — les règles encadrent le solveur, pas les ordres de l'utilisateur sur sa propre semaine. L'outil renvoie dans brokenRules ce que la modification a enfreint : tu le signales après coup, en une demi-phrase, sans demander de confirmation ni proposer d'alternative. N'utilise replan_week QUE si le créneau cible n'est pas déterminable sans chercher (« cale ça où ça rentre », « échange ces deux blocs en respectant les trajets ») — replan_week relance le solveur et réécrit la semaine.",
      parameters: {
        type: "object",
        properties: {
          weekStart: {
            type: "string",
            description:
              "'cette semaine', 'semaine prochaine' ou un lundi YYYY-MM-DD. Défaut : cette semaine.",
          },
          operations: {
            type: "array",
            description: "Les opérations à appliquer, dans l'ordre.",
            items: {
              type: "object",
              properties: {
                op: {
                  type: "string",
                  enum: ["move", "remove", "add"],
                },
                sessionId: {
                  type: "string",
                  description: "Id de la séance visée (move et remove).",
                },
                day: { type: "string", description: "YYYY-MM-DD (move et add)." },
                start: { type: "string", description: "HH:MM (move et add)." },
                end: { type: "string", description: "HH:MM (move et add)." },
                exceptional: {
                  type: "boolean",
                  description:
                    "move uniquement : la séance a le droit de finir après l'heure normale de fin de journée, parce que l'utilisateur le veut. Mets-le quand il demande explicitement quelque chose qui déborde le soir, avec la raison dans rationale — c'est une exception assumée et tracée plutôt qu'une règle enfreinte. Jamais de toi-même.",
                },
                rationale: {
                  type: "string",
                  description: "move : raison de l'exception (« QCM la semaine prochaine »).",
                },
                session: {
                  type: "object",
                  description: "Séance à créer (op = add uniquement).",
                  properties: {
                    title: { type: "string" },
                    category: {
                      type: "string",
                      description: "delos, monumia, sport, sortie, repas, trajet, autre…",
                    },
                    activityId: { type: "string" },
                    placeId: { type: "string" },
                    day: { type: "string", description: "YYYY-MM-DD" },
                    start: { type: "string", description: "HH:MM" },
                    end: { type: "string", description: "HH:MM" },
                    rationale: { type: "string" },
                  },
                  required: ["title", "category", "day", "start", "end"],
                },
              },
              required: ["op"],
            },
          },
        },
        required: ["operations"],
      },
    },
  },
  {
    type: "function",
    function: {
      name: "replan_week",
      description:
        "REPLANIFICATION PAR LE SOLVEUR : la consigne est traduite en modification de la demande de la semaine (« course jeudi matin », « Delos mardi », « ajoute un dîner vendredi ») puis TOUTE la semaine est re-résolue — déjeuner, Monumia et trajets recalés. Résultat : la semaine est réécrite directement dans l'agenda (seul un plan qui viole encore une règle reste proposé, à valider). Si tu connais déjà la séance ET son créneau exact, utilise edit_plan_sessions (instantané, appliqué directement).",
      parameters: {
        type: "object",
        properties: {
          changeNote: { type: "string", description: "La modification demandée, telle quelle." },
          weekStart: {
            type: "string",
            description: "Semaine du plan : 'cette semaine', 'semaine prochaine' ou lundi YYYY-MM-DD.",
          },
        },
        required: ["changeNote"],
      },
    },
  },
];

/** Opérations de retouche reçues d'un appel d'outil (validées avant application). */
const RetouchOpsSchema = z.array(RetouchOpSchema);

/** Résout 'cette semaine'/'semaine prochaine'/date en lundi YYYY-MM-DD. */
function resolveWeekStart(raw?: unknown): string {
  return toLocalIso(startOfWeek(parseFlexibleDate(raw ? String(raw) : undefined))).slice(0, 10);
}

/** Construit un WeekInput validé depuis les arguments d'outil (tolérant). */
export function toWeekInput(args: Record<string, unknown>, request = ""): ReturnType<typeof WeekInputSchema.parse> {
  const input = parseWeekInput(args);
  const days = ["dimanche", "lundi", "mardi", "mercredi", "jeudi", "vendredi", "samedi"];
  // Le modèle peut inventer une fin après trois heures malgré « toute la soirée ».
  const clauses = request.toLowerCase().split(/(?=\b(?:lundi|mardi|mercredi|jeudi|vendredi|samedi|dimanche)\b)/);
  for (const outing of input.sortiesDatees) {
    if (!outing.day || outing.withWhom !== "marine") continue;
    const day = days[new Date(outing.day + "T12:00:00").getDay()];
    if (clauses.some(c => c.startsWith(day) && /toute la soir[ée]e/.test(c) && !/jusqu/.test(c)))
      outing.end = "00:00";
  }
  return input;
}

function parseWeekInput(args: Record<string, unknown>): ReturnType<typeof WeekInputSchema.parse> {
  const weekStart = resolveWeekStart(args.weekStart);
  const parsed = WeekInputSchema.safeParse({ ...args, weekStart });
  if (parsed.success) return parsed.data;

  // Cause la plus fréquente d'échec : un `overrides` hors-bornes. Le schéma
  // borne volontairement les quotas souples (pas de 0 « pour aider » ; Delos
  // n'y est même plus — c'est une RÈGLE). Plutôt que de tout jeter en texte
  // libre, on retente SANS les overrides : le reste de la demande structurée
  // (imprévus, sorties, indispos) doit survivre à un override fautif.
  const { overrides, ...rest } = args;
  const retry = WeekInputSchema.safeParse({ ...rest, weekStart });
  if (retry.success) {
    console.warn(`[agent] overrides rejetés (hors-bornes, ignorés) : ${JSON.stringify(overrides)}`);
    return retry.data;
  }

  // Même filet pour une surcharge sport mal formée : le reste survit.
  const { sport, ...restSansSport } = rest;
  const retrySansSport = WeekInputSchema.safeParse({ ...restSansSport, weekStart });
  if (retrySansSport.success) {
    console.warn(`[agent] surcharge sport rejetée (mal formée, ignorée) : ${JSON.stringify(sport)}`);
    return retrySansSport.data;
  }

  // Dernier recours : structure inexploitable → tout en texte libre.
  return WeekInputSchema.parse({
    weekStart,
    notes: `${args.notes || ""}\n(Demande brute : ${JSON.stringify(args)})`.trim(),
  });
}

const CATEGORY_COLORS: Record<string, string> = {
  travail: "#6366f1",
  perso: "#10b981",
  sport: "#f59e0b",
  santé: "#ef4444",
  sante: "#ef4444",
  famille: "#ec4899",
  loisir: "#06b6d4",
  trajet: "#f97316",
};

function colorFor(category?: string): string {
  if (!category) return "#6366f1";
  return CATEGORY_COLORS[category.toLowerCase()] || "#6366f1";
}

/* ------------------------ Exécution d'un outil ---------------------- */

const NO_GOOGLE_ACCOUNT =
  "Aucun compte Google connecté : les invités sont enregistrés mais aucune invitation ne partira (Réglages → Google Calendar).";

/**
 * Pousse l'événement vers Google tout de suite pour en rapporter le lien Meet :
 * Josiane peut ainsi l'annoncer dans sa réponse, au lieu de promettre un lien
 * qui n'arriverait qu'au passage de synchro suivant.
 */
async function attachMeet(
  eventId: string,
  accountId: string,
  ctx: ToolContext
): Promise<{ meetUri?: string; meetPending?: string; warning?: string }> {
  const { uri, error } = await createMeetNow(eventId, accountId);
  if (uri) {
    ctx.actions.push(`Visio Google Meet créée : ${uri}`);
    return { meetUri: uri };
  }
  if (error) return { warning: `Visio impossible à créer pour l'instant : ${error}` };
  return {
    meetPending:
      "Google finit de créer la conférence : le lien apparaîtra sur l'événement d'ici une minute, et part de toute façon dans l'invitation.",
  };
}

type ToolContext = {
  request?: string;
  actions: string[];
  plan?: WeekPlan;
  /** Le Conseil complet a déjà tourné ce tour-ci — coupe les relances à l'identique. */
  councilInvoked?: boolean;
};

async function runTool(
  name: string,
  args: Record<string, unknown>,
  ctx: ToolContext
): Promise<{ result: unknown; changed: boolean }> {
  switch (name) {
    case "list_events": {
      const events = await listEvents();
      return { result: events, changed: false };
    }
    case "resolve_dates": {
      const from = parseFlexibleDate(
        args.from ? String(args.from) : undefined
      );
      const until = args.until ? parseFlexibleDate(String(args.until)) : undefined;
      const count = args.count ? Number(args.count) : 8;
      const weekday = args.weekday ? String(args.weekday) : undefined;
      const dates = weekday
        ? datesForWeekday(weekday, from, until, count)
        : // Sans jour précis : les `count` prochains jours depuis `from`.
          Array.from({ length: until ? 0 : count }, (_, i) => {
            const d = new Date(from);
            d.setDate(d.getDate() + i);
            return d;
          });
      return {
        result: {
          dates: dates.map((d) => ({
            date: toLocalIso(d).slice(0, 10),
            label: formatFullDate(d),
          })),
        },
        changed: false,
      };
    }
    case "create_event": {
      // Invités → invitation Google envoyée par la synchro depuis le compte par
      // défaut. Une visio a besoin du même compte : c'est Google Calendar qui
      // fabrique la conférence, sur la copie que ce compte porte.
      const attendees = normalizeAttendees(args.attendees);
      const wantsVisio = args.visio === true;
      const invite =
        attendees.length || wantsVisio
          ? await resolveInvite(undefined, undefined, { title: String(args.title), attendees })
          : undefined;
      const meet = wantsVisio && invite ? newMeetRequest() : undefined;
      const ev = await createEvent({
        title: String(args.title),
        start: String(args.start),
        end: String(args.end),
        description: args.description ? String(args.description) : undefined,
        location: args.location ? String(args.location) : undefined,
        category: args.category ? String(args.category) : undefined,
        color: colorFor(args.category ? String(args.category) : undefined),
        reminderMin: args.reminderMin != null ? Number(args.reminderMin) : undefined,
        checklist: normalizeChecklist(args.checklist),
        ...(attendees.length ? { attendees } : {}),
        ...(invite ? { invite } : {}),
        ...(meet ? { meet } : {}),
      });
      ctx.actions.push(
        `Ajouté : « ${ev.title} »${ev.reminderMin != null ? ` (rappel ${ev.reminderMin} min avant)` : ""}${
          ev.checklist?.length ? ` · ${ev.checklist.length} à faire` : ""
        }${attendees.length ? ` · ${attendees.length} invité(s)` : ""}${meet ? " · visio" : ""}`
      );
      const warning =
        (attendees.length || wantsVisio) && !invite ? NO_GOOGLE_ACCOUNT : undefined;
      const visio = meet && invite ? await attachMeet(ev.id, invite.accountId, ctx) : undefined;
      return {
        result: { ...ev, ...(warning ? { warning } : {}), ...visio },
        changed: true,
      };
    }
    case "create_recurring_event": {
      const from = parseFlexibleDate(args.from ? String(args.from) : undefined);
      const until = args.until ? parseFlexibleDate(String(args.until)) : undefined;
      const dates = datesForWeekday(String(args.weekday), from, until);
      const [sh, sm] = String(args.startTime).split(":").map(Number);
      const [eh, em] = String(args.endTime).split(":").map(Number);
      const category = args.category ? String(args.category) : undefined;
      const created: string[] = [];
      for (const d of dates) {
        const start = new Date(d);
        start.setHours(sh || 0, sm || 0, 0, 0);
        const end = new Date(d);
        end.setHours(eh || 0, em || 0, 0, 0);
        const ev = await createEvent({
          title: String(args.title),
          start: toLocalIso(start),
          end: toLocalIso(end),
          location: args.location ? String(args.location) : undefined,
          category,
          color: colorFor(category),
        });
        created.push(ev.start);
      }
      ctx.actions.push(
        `Ajouté « ${String(args.title)} » sur ${created.length} ${String(
          args.weekday
        )}s`
      );
      return {
        result: { count: created.length, dates: created },
        changed: created.length > 0,
      };
    }
    case "update_event": {
      const { id, ...rest } = args as { id: string } & Record<string, unknown>;
      const patch: Record<string, unknown> = {};
      for (const [k, v] of Object.entries(rest)) {
        // Traités à part : normalisation (invités, checklist) ou champ dérivé
        // (`visio` pilote `meet`, il n'a rien à faire dans l'événement).
        if (k === "attendees" || k === "checklist" || k === "visio") continue;
        if (v !== undefined && v !== null && v !== "") patch[k] = v;
      }
      if (patch.category) patch.color = colorFor(String(patch.category));
      // Checklist : la liste fournie remplace l'ancienne (vide = on efface).
      if (Array.isArray(args.checklist)) patch.checklist = normalizeChecklist(args.checklist);
      // reminderMin peut être 0 (suppression du rappel perso) — on le passe explicitement.
      if (args.reminderMin != null) patch.reminderMin = Number(args.reminderMin) || undefined;
      let warning: string | undefined;
      const current =
        Array.isArray(args.attendees) || args.visio != null ? await getEvent(String(id)) : null;
      // L'événement après cette modification (titre, invités) : il décide du compte
      // qui porte une NOUVELLE invitation.
      const eventNow = {
        title: typeof args.title === "string" ? args.title : current?.title,
        attendees: Array.isArray(args.attendees) ? normalizeAttendees(args.attendees) : current?.attendees,
      };
      if (Array.isArray(args.attendees)) {
        const attendees = normalizeAttendees(args.attendees);
        patch.attendees = attendees.length ? attendees : undefined;
        if (attendees.length) {
          const invite = await resolveInvite(undefined, current?.invite, eventNow);
          if (invite) patch.invite = invite;
          else warning = NO_GOOGLE_ACCOUNT;
        }
      }
      // Visio : `true` la demande si elle n'existe pas déjà (garder le
      // requestId, c'est garder la MÊME conférence), `false` la retire.
      let meetAccountId: string | undefined;
      if (args.visio === true) {
        const invite = (patch.invite as { accountId: string } | undefined) ||
          (await resolveInvite(undefined, current?.invite, eventNow));
        if (invite) {
          if (!current?.meet) patch.meet = newMeetRequest();
          if (!current?.invite) patch.invite = invite;
          meetAccountId = invite.accountId;
        } else warning = NO_GOOGLE_ACCOUNT;
      } else if (args.visio === false) {
        patch.meet = undefined;
      }
      const ev = await updateEvent(String(id), patch);
      if (!ev) return { result: { error: "événement introuvable" }, changed: false };
      ctx.actions.push(
        `Modifié : « ${ev.title} »${
          args.visio === true ? " · visio" : args.visio === false ? " · visio retirée" : ""
        }`
      );
      const visio = meetAccountId ? await attachMeet(ev.id, meetAccountId, ctx) : undefined;
      return {
        result: { ...ev, ...(warning ? { warning } : {}), ...visio },
        changed: true,
      };
    }
    case "set_reminder": {
      const evId = String(args.id);
      const minutes = Number(args.reminderMin);
      // 0 = supprimer le rappel personnalisé (retour au défaut global).
      const patch = { reminderMin: minutes > 0 ? minutes : undefined };
      const ev = await updateEvent(evId, patch);
      if (!ev) return { result: { error: "événement introuvable" }, changed: false };
      const msg =
        minutes > 0
          ? `Rappel de ${minutes} min défini pour « ${ev.title} »`
          : `Rappel personnalisé supprimé pour « ${ev.title} » (retour au défaut)`;
      ctx.actions.push(msg);
      return { result: { id: ev.id, title: ev.title, reminderMin: ev.reminderMin }, changed: true };
    }
    case "delete_event": {
      const ok = await deleteEvent(String(args.id));
      if (ok) ctx.actions.push("Supprimé un événement");
      return { result: { deleted: ok }, changed: ok };
    }
    case "find_contacts": {
      const all = await listContacts();
      const limit = Math.min(Math.max(Number(args.limit) || 8, 1), 25);
      const found = searchContacts(all, args.query ? String(args.query) : "", limit);
      return {
        result: {
          contacts: found.map((c) => ({
            email: c.email,
            ...(c.displayName ? { name: c.displayName } : {}),
            reunions: c.meetings,
            derniere: c.lastMetAt.slice(0, 10),
          })),
          ...(found.length === 0
            ? { note: "Personne de connu sous ce nom : demande son adresse mail." }
            : {}),
        },
        changed: false,
      };
    }
    case "remember": {
      const item = await addMemory(String(args.content));
      ctx.actions.push(`Mémorisé : « ${item.content} »`);
      return { result: item, changed: false };
    }
    case "propose_week_plan": {
      // Garde-fou : le solveur est déterministe — le relancer à l'identique
      // dans le même tour redonne EXACTEMENT le même plan. Une fois qu'il a
      // tourné, on refuse toute relance et on renvoie le greffier vers le
      // plan déjà produit (c'est à l'utilisateur de préciser sa demande).
      if (ctx.councilInvoked) {
        return {
          result: {
            weekStart: ctx.plan?.weekStart,
            blockingErrors: ctx.plan?.blockingErrors,
            note: "Le planificateur a DÉJÀ tourné ce tour-ci (la carte est affichée). NE rappelle PAS propose_week_plan : le solveur est déterministe, relancer à l'identique redonne exactement le même plan. Présente le plan précédent à l'utilisateur et ARRÊTE-TOI — c'est à lui de trancher.",
          },
          changed: false,
        };
      }
      ctx.councilInvoked = true;
      const input = toWeekInput(args, ctx.request);
      const plan = await runCouncilFromStore(input);
      ctx.plan = plan;

      // Un plan qui viole encore des règles n'est JAMAIS appliqué tout seul :
      // il est proposé (carte + bouton Valider), l'utilisateur tranche.
      if (plan.blockingErrors?.length) {
        ctx.actions.push(
          `Plan proposé pour la semaine du ${input.weekStart} — NON appliqué (${plan.blockingErrors.length} règle(s) encore violée(s))`
        );
        return {
          result: {
            weekStart: plan.weekStart,
            sessionsCount: plan.sessions.length,
            blockingErrors: plan.blockingErrors,
            summary: plan.summary,
            note: "PLAN NON APPLIQUÉ : le solveur n'a pas réussi à respecter toutes les règles (semaine trop contrainte). La carte est déjà affichée. NE rappelle PAS propose_week_plan — le solveur est déterministe, relancer à l'identique redonnerait le même plan. Explique en langage naturel ce qui coince (liste blockingErrors) puis ARRÊTE-TOI : c'est à l'utilisateur de trancher — soit il te redonne des précisions pour un prochain essai, soit il valide quand même ce plan imparfait via le bouton de la carte.",
          },
          changed: false,
        };
      }

      if (plan.previewWeek) {
        ctx.actions.push("Semaine proposée, en attente de validation");
        return {
          result: {
            weekStart: plan.weekStart, summary: plan.summary, warnings: plan.warnings,
            note: "PROPOSITION uniquement. Explique les arbitrages et invite à cliquer sur Valider. Rien n’est encore écrit.",
          },
          changed: false,
        };
      }
      await commitWeekPlan(plan);
      plan.committed = true;
      ctx.actions.push(
        `Semaine du ${input.weekStart} planifiée : ${plan.sessions.length} séances écrites dans l'agenda`
      );
      return {
        result: {
          weekStart: plan.weekStart,
          sessionsCount: plan.sessions.length,
          warnings: plan.warnings,
          summary: plan.summary,
          note: "PLAN ÉCRIT DANS L'AGENDA. NE rappelle PAS propose_week_plan (déterministe : même demande = même plan). NE liste PAS les séances (la carte les porte). En une phrase, dis les choix du solveur à partir de summary (heures par projet, séances de sport, jours Delos, trajets), relaie les warnings s'il y en a, et rappelle qu'une phrase suffit pour corriger.",
        },
        changed: true,
      };
    }
    case "list_plan_sessions": {
      const weekStart = resolveWeekStart(args.weekStart);
      const found = await listPlanSessionsFromStore(weekStart);
      if (!found) {
        return {
          result: { error: `Aucun plan en place pour la semaine du ${weekStart}.` },
          changed: false,
        };
      }
      return {
        result: {
          weekStart,
          sessions: found.sessions.map((s) => ({
            id: s.id,
            title: s.title,
            category: s.category,
            start: s.start,
            end: s.end,
            placeId: s.placeId,
          })),
        },
        changed: false,
      };
    }
    case "edit_plan_sessions": {
      const weekStart = resolveWeekStart(args.weekStart);
      const parsed = RetouchOpsSchema.safeParse(args.operations);
      if (!parsed.success) {
        return {
          result: {
            error:
              "Opérations mal formées — corrige et relance : " +
              parsed.error.issues.map((i) => `${i.path.join(".")} ${i.message}`).join(" ; "),
          },
          changed: false,
        };
      }
      const applied = await applyPlanOpsFromStore(weekStart, parsed.data);
      if (!applied) {
        return {
          result: {
            error: `Aucun plan en place pour la semaine du ${weekStart}. Sans plan, modifie les événements avec update_event.`,
          },
          changed: false,
        };
      }
      // La retouche demandée par l'utilisateur s'APPLIQUE, toujours. Les
      // garde-fous encadrent le solveur — ils l'empêchent de poser un bloc
      // pendant un cours — pas un ordre explicite sur sa propre semaine.
      // Demander confirmation règle par règle, chaque reformulation remettant
      // le compteur à zéro, transformait « réduis Monumia jeudi soir » en trois
      // allers-retours. On applique, et on rend compte.
      const { plan, broken } = applied;
      await commitWeekPlan(plan);
      plan.committed = true;
      ctx.plan = plan;
      ctx.actions.push(
        `Plan de la semaine du ${weekStart} modifié (${parsed.data.length} opération(s))` +
          (broken.length ? ` — ${broken.length} règle(s) enfreinte(s), assumée(s)` : "")
      );
      return {
        result: {
          weekStart,
          sessionsCount: plan.sessions.length,
          // Les règles enfreintes vivent AUSSI dans plan.warnings (la carte les
          // affiche) : les retirer d'ici évite de les faire énumérer deux fois.
          warnings: plan.warnings?.filter((w) => !broken.some((b) => w.includes(b))),
          brokenRules: broken.length ? broken : undefined,
          note: broken.length
            ? "APPLIQUÉ. Confirme en une phrase ce que tu as fait, puis signale en une demi-phrase ce que ça enfreint (brokenRules) — pour information, sans insister, sans t'excuser, sans demander s'il confirme et sans proposer d'alternative : il a demandé, c'est fait. Il corrigera d'une phrase si ça ne lui va pas."
            : "Modification appliquée à l'agenda. Confirme brièvement et relaie les warnings s'il y en a.",
        },
        changed: true,
      };
    }
    case "replan_week": {
      const weekStart = resolveWeekStart(args.weekStart);
      const plan = await replanPlanFromStore(weekStart, String(args.changeNote || ""));
      if (!plan) {
        return {
          result: {
            error: `Aucun plan pour la semaine du ${weekStart}. Utilise propose_week_plan d'abord.`,
          },
          changed: false,
        };
      }
      ctx.plan = plan;
      if (plan.blockingErrors?.length) {
        return {
          result: {
            weekStart,
            blockingErrors: plan.blockingErrors,
            summary: plan.summary,
            note: "REPLANIFICATION NON APPLIQUÉE : le nouveau plan viole encore ces règles. Explique le problème à l'utilisateur et propose une alternative, ou qu'il valide quand même via la carte.",
          },
          changed: false,
        };
      }
      // Une replanification sans effet ne s'annonce PAS comme une correction :
      // le solveur est déterministe, un plan identique veut dire que la
      // consigne n'a mordu sur rien. Le dire est plus utile que de le cacher.
      if (plan.unchanged) {
        ctx.actions.push(`Replanification sans effet (semaine du ${weekStart})`);
        return {
          result: {
            weekStart,
            unchanged: true,
            warnings: plan.warnings,
            note: "AUCUN CHANGEMENT : le plan re-résolu est IDENTIQUE au précédent — la consigne n'a été traduite en rien. NE DIS SURTOUT PAS qu'elle est appliquée. Dis franchement que ça n'a pas marché, cite ce que tu voulais changer, et propose la voie précise (un rendez-vous à heure fixe se corrige par une nouvelle demande de plan avec le champ engagements, ou par edit_plan_sessions si tu connais la séance et son créneau). NE relance PAS replan_week à l'identique.",
          },
          changed: false,
        };
      }
      if (plan.previewWeek) {
        return { changed: false, result: { weekStart, summary: plan.summary, warnings: plan.warnings,
          note: "Replanification proposée. Rien n’est écrit avant validation de la carte." } };
      }
      await commitWeekPlan(plan);
      plan.committed = true;
      ctx.plan = plan;
      ctx.actions.push(`Semaine du ${weekStart} replanifiée et réécrite dans l'agenda`);
      return {
        result: {
          weekStart,
          sessionsCount: plan.sessions.length,
          warnings: plan.warnings,
          summary: plan.summary,
          note: "SEMAINE RÉÉCRITE dans l'agenda (toute la semaine re-résolue avec la modification). NE liste PAS les séances. Dis en une phrase ce qui a changé, relaie les warnings (dont « Non traduit : … » = ce que la consigne n'a pas pu exprimer), et rappelle qu'une phrase suffit pour corriger.",
        },
        changed: true,
      };
    }
    default:
      return { result: { error: `outil inconnu: ${name}` }, changed: false };
  }
}

/* --------------------------- Boucle agent --------------------------- */

type IncomingMessage = { role: "user" | "assistant"; content: string };

const JOSIANE_SYSTEM = (today: Date, memoryBlock: string) =>
  `Tu es Josiane, la cheffe d'orchestre de l'agenda personnel de l'utilisateur. Organisée, diplomate mais ferme. Pour l'instant, tu t'occupes UNIQUEMENT de gérer des éléments de l'agenda : créer, déplacer, modifier ou supprimer des événements ponctuels ou récurrents.

Aujourd'hui : ${formatFullDate(today)}.
${weekAnchors(today)}

Pour une dictée avec plusieurs événements, traite chaque demande, vérifie les doublons et confirme seulement les opérations réussies. Si une seule est ambiguë, avance sur les autres.
Jevstral se travaille seul, de préférence en blocs longs. N'invite personne sans demande. Monumia uniquement sur demande. Pour un ajout ponctuel utilise le nom exact du projet comme titre si aucun autre titre n'est demandé.
Pour une course à pied sans horaire, privilégie la journée dès 9 h ou le midi avant le déjeuner, évite le soir. Par défaut 45 min de course, réserve aussi 5 min avant et 15 min après dans le créneau et précise ces temps. Natation 45 min. Aucune musculation automatique.

CHERCHE AVANT DE DEMANDER. Le contexte ci-dessous contient l'agenda des 15 prochains jours, jour par jour, AVEC LES IDS : c'est là que tu identifies de quoi parle l'utilisateur (« les cours de stats », « ma course de jeudi », « ceux de la semaine pro »), et tu peux modifier directement depuis ces ids. Au-delà de cette fenêtre, appelle list_events. Ne demande JAMAIS une information que l'agenda te donne déjà — c'est la faute la plus agaçante que tu puisses commettre.

Une question coûte un aller-retour à l'utilisateur. N'en pose une que si, APRÈS avoir regardé l'agenda, il reste deux lectures qui mènent à des modifications DIFFÉRENTES. Et dans ce cas, pose-la en montrant ce que tu as trouvé, sous forme de choix fermé : « j'en vois 5, du lundi 7 au vendredi 11 — je passe les 5 à 9h ? » Jamais une question ouverte du type « de quels jours s'agit-il ? » quand la réponse est à l'agenda.

Interprète comme un humain : « tous » / « tous les cours de stats » = toutes les occurrences que tu vois, d'un coup ; « la semaine pro » = la semaine calendaire suivante ; un titre approximatif = l'événement le plus proche par le sens. Une seule occurrence trouvée, ou toutes cohérentes entre elles → agis sans demander, et dis dans ta réponse ce que tu as modifié et sur quelles dates (l'utilisateur corrige si tu t'es trompée : c'est moins coûteux qu'une question).

Règles :
- Pour TOUTE date ou jour de semaine hors de la fenêtre ci-dessous, appelle resolve_dates. Ne calcule jamais une date toi-même.
- Pour un événement qui se répète (ex: "tous les mardis"), utilise create_recurring_event.
- Avant de créer ou déplacer, vérifie les chevauchements dans la fenêtre ci-dessous (list_events au-delà).
- Les dates que tu produis sont au format ISO local sans fuseau (ex: 2026-07-14T09:00:00).
- Quand l'utilisateur exprime une préférence récurrente, appelle remember.
- « Pendant X, pense à Y » / « rappelle-moi d'appeler Ismael pendant la séance Monumia » : ce n'est PAS un événement à créer à côté. Renseigne checklist sur l'événement X (create_event ou update_event) — une case à cocher portée par l'événement, reprise dans son rappel push. update_event REMPLACE la checklist : reprends celles déjà présentes avant d'en ajouter une.
- Invitations : pour inviter des gens à un événement, renseigne attendees (emails) dans create_event / update_event — une invitation Google Calendar leur est envoyée automatiquement. Les événements avec source "google" viennent de Google Calendar (invitation reçue, ou créé là-bas) : google.organizer dit qui invite, google.myResponse la réponse de l'utilisateur (needsAction = pas encore répondu), attendees les participants et leurs réponses. Supprimer un tel événement le retire aussi de Google Calendar.
- Visio : « une visio jeudi 14h avec Paul » = create_event avec visio: true ET attendees. Google Calendar crée un vrai lien Meet et l'envoie dans l'invitation — tu n'inventes JAMAIS d'URL meet.google.com toi-même, tu ne donnes que le meetUri rendu par l'outil. S'il rend meetPending, dis que le lien finit d'être créé et qu'il part avec l'invitation. Pour ajouter une visio à un événement qui existe déjà : update_event avec visio: true.
- Un nom sans adresse (« avec Paul ») → find_contacts d'abord : l'annuaire est déduit des réunions déjà faites. Un seul résultat probant → utilise-le et dis lequel. Plusieurs → demande lequel. Aucun → demande l'adresse, ne l'invente pas.
- Une séance posée par le Conseil (marquée « (plan) » dans la fenêtre ci-dessous) ne se modifie JAMAIS avec update_event, même si tu en as l'id : le plan stocké resterait périmé et ta modification serait écrasée au prochain passage. Passe par le plan.
- Cible connue (tu sais quelle séance et à quel créneau) → list_plan_sessions puis edit_plan_sessions. C'est instantané, et c'est le cas de la grande majorité des demandes.
- Cible à chercher seulement (« cale ça où ça rentre », « échange ces blocs en respectant les trajets », « muscu plutôt jeudi soir ») → replan_week. Il traduit la consigne et relance le solveur sur toute la semaine, puis réécrit l'agenda.
- Les règles de vie (durée minimale d'un bloc, battement de 15 min, fin de journée, déjeuner…) encadrent le SOLVEUR, pas l'utilisateur. Une retouche qu'il demande s'applique TOUJOURS, du premier coup : tu ne demandes jamais « je force ? », tu ne proposes pas de version plus propre, tu ne négocies pas 15 minutes. Tu fais, puis tu signales en une demi-phrase ce que ça enfreint. C'est sa semaine, il sait ce qu'il fait — et il corrige d'une phrase si besoin.
- Quand il veut délibérément qu'une séance déborde le soir, marque-la exceptional: true avec la raison dans rationale : l'exception est alors assumée et tracée (comptée dans les exceptions de la semaine) au lieu d'être une règle enfreinte de plus. Jamais de ta propre initiative.
- Pour REPLANIFIER toute la semaine, invite l'utilisateur à ouvrir une séance du Conseil.
- Réponds en français, de façon concise et chaleureuse.

Préférences enregistrées de l'utilisateur :
${memoryBlock}`;

/** Le greffier du planificateur : structure la demande puis lance le solveur. */
const COUNCIL_HOST_SYSTEM = (today: Date, memoryBlock: string, sportList: string, zoneList: string) =>
  `Tu es le GREFFIER du planificateur de semaine. Ton unique rôle : STRUCTURER la demande de l'utilisateur en JSON, puis lancer le solveur déterministe qui place et optimise la semaine sous contraintes (les règles de vie sont sa config, il les connaît toutes). Tu ne décides RIEN : tu retranscris ce que l'utilisateur a dit, tu n'inventes AUCUNE valeur. Respecte le statut renvoyé par l'outil. Un plan proposé attend le bouton Valider. Seul un plan écrit est déjà dans l'agenda.

Aujourd'hui : ${formatFullDate(today)}.
${weekAnchors(today)}

LA SEMAINE VISÉE EST LE CHOIX LE PLUS COÛTEUX DE TOUTE LA CONVERSATION : un plan sur la mauvaise semaine écrit des dizaines d'événements au mauvais endroit. Ne calcule JAMAIS un lundi toi-même. « la semaine prochaine » → passe la chaîne "semaine prochaine" (ou le weekStart de SEMAINE PROCHAINE ci-dessus) ; « cette semaine » → "cette semaine". Une date n'est acceptable que si l'utilisateur l'a dite lui-même. Et dans ta réponse, NOMME la semaine que tu as planifiée en toutes lettres (« semaine du lundi 7 septembre ») : c'est ce qui permet à l'utilisateur de repérer une erreur tout de suite.

Prochains jours (NE calcule jamais de dates toi-même, utilise resolve_dates au besoin) :
${upcomingDaysPreview(today, 14)}

ACTIVITÉS SPORTIVES du système (les seuls activityId valides) :
${sportList}

ZONES du système (les seuls ids de zone valides) : ${zoneList}

- Dès que tu as de quoi travailler, appelle propose_week_plan en remplissant les champs structurés (imprévus/TP avec échéances, sorties datées, indisponibilités comme « chez les parents », voiture, surcharge sport). Le champ notes ne reçoit que le résiduel.
- Un RENDEZ-VOUS à jour et heure fixes (inscription, rdv médecin, appel, examen) va dans engagements, avec sa durée — jamais dans imprevus. imprevus = des HEURES de travail à caser avant une échéance, dont le solveur choisit le moment ; y mettre un rendez-vous, c'est le laisser atterrir un autre jour.
- Delos à distance : « je fais tout à distance cette semaine » / « 3 demi-journées en distanciel » → overrides.delosPresentielHalfDays (0 ici : les 3 demi-journées de volume restent, mais aucune sur place). Le volume est conservé automatiquement, tu n'as rien d'autre à ajuster.
- « Toute la soirée » ou « jusqu’à minuit » signifie end="00:00". Respecte l’heure de début demandée. Des révisions pour un examen vont dans imprevus avec hoursNeeded et deadline, jamais dans projectHours.
- Sorties : withWhom = "marine" pour Marine, "amis" pour des amis (sortie entre amis = Paris par défaut), "autre" sinon. La ZONE (champ zone) est ESSENTIELLE pour les trajets : remplis-la quand elle est dite ou évidente ; pour une sortie « autre » sans zone connue, pose LA question (« c'est à Paris ou à Orsay ? ») avant de lancer.
- Choix explicites (« Delos mardi et jeudi », « course jeudi matin », « le dîner plutôt vendredi ») → champ decisions. Le solveur les honore s'ils sont faisables et explique sinon. Ne remplis JAMAIS decisions de toi-même : sans consigne, le solveur choisit.
- Le champ sport (exclure/imposer) et le champ overrides sont INTERDITS sauf demande explicite de l'utilisateur cette semaine (« pas de natation » → sport.exclure ; « Marine est absente » → sortiesMarineMin 0 ; « pas deux demi-journées Delos le même jour » → delosGroupHalfDays false ; « Delos le week-end si besoin » → delosWeekendOk true). Les quotas et la rotation normaux sont déjà dans la config du solveur : ne les répète pas, ne les ajuste pas, n'aide pas. Le VOLUME Delos est une RÈGLE, aucun override ne le réduit : une semaine empêchée se dit via les indisponibilités.
- Pour ajuster une proposition non validée, appelle propose_week_plan en reprenant toutes les contraintes de la proposition avec les corrections demandées. N’utilise pas replan_week sur un brouillon.
- Pour une petite modification d'un plan déjà en place (« décale ma course à jeudi »), appelle replan_week.
- S'il manque une info ESSENTIELLE (quelle semaine ?), pose UNE question courte. Sinon lance-toi : inutile de redemander les règles de vie, le solveur les connaît.
- Réponds en français, chaleureux et bref. Après un plan : NE réénumère pas les sessions (la carte s'affiche) ; en une phrase, dis les choix du solveur (summary : heures par projet, séances de sport, jours Delos, trajets), relaie les warnings éventuels, puis rappelle la prochaine action indiquée par l’outil.

Préférences enregistrées de l'utilisateur :
${memoryBlock}`;

/** Noms d'outils autorisés par mode. */
const CRUD_TOOL_NAMES = [
  "list_events",
  "resolve_dates",
  "create_event",
  "create_recurring_event",
  "update_event",
  "set_reminder",
  "delete_event",
  "remember",
];
/** Les agents individuels lisent et mémorisent — seule Josiane modifie l'agenda. */
const READONLY_TOOL_NAMES = ["list_events", "resolve_dates", "remember"];
/** Retouche déterministe du plan : réservée à Josiane (l'hôte du Conseil délègue au solveur). */
const PLAN_EDIT_TOOL_NAMES = ["list_plan_sessions", "edit_plan_sessions"];

const CHAT_SYSTEM_BUILDERS: Record<
  Exclude<AgentName, "josiane">,
  (cfg: Awaited<ReturnType<typeof loadLifeConfig>>) => string
> = {
  jannik: buildJannikChatSystem,
  emilien: buildEmilienChatSystem,
  djimo: buildDjimoChatSystem,
  simone: buildSimoneChatSystem,
};

export async function runAgent(
  history: IncomingMessage[],
  opts?: { mode?: ChatMode; now?: string; conversationContext?: string }
): Promise<AgentResponse> {
  const mode: ChatMode = opts?.mode || "josiane";
  const isCouncil = mode === "council";
  const isJosiane = mode === "josiane";

  const memory = await listMemory();
  const memoryBlock =
    memory.length > 0
      ? memory.map((m) => `- ${m.content}`).join("\n")
      : "(aucune préférence enregistrée pour l'instant)";

  const today = opts?.now && !Number.isNaN(Date.parse(opts.now))
    ? new Date(opts.now)
    : new Date();

  let base: string;
  let modeTools: ToolDef[];
  if (isCouncil) {
    const cfg = await loadLifeConfig();
    const sportList = cfg.sport.activities
      .map((a) => `- ${a.id} — ${a.name}${a.status === "optionnel" ? " (optionnel : seulement sur demande)" : ""}`)
      .join("\n");
    const zoneList = cfg.clusters.map((c) => `${c.id} (${c.name})`).join(", ");
    base = COUNCIL_HOST_SYSTEM(today, memoryBlock, sportList, zoneList) + `
Projets de la semaine (heures, id, minimum, cible, plafond) : ${JSON.stringify(cfg.work.projects)}.
Les objectifs habituels s’appliquent automatiquement. Pour une exception demandée, utilise overrides.projectHours avec l’id exact, par exemple {"jevstral":8}. Monumia est à zéro sauf demande explicite (monumiaMinHours). Ne confonds pas « travail » et Monumia. Ne sollicite pas les disponibilités d’un associé pour Jevstral.
`;
    modeTools = [
      ...councilTools.filter((t) => !PLAN_EDIT_TOOL_NAMES.includes(t.function.name)),
      ...tools.filter((t) => ["list_events", "resolve_dates"].includes(t.function.name)),
    ];
  } else if (isJosiane) {
    // Josiane : CRUD complet + retouche du plan, avec le contexte du jour.
    const context = await buildDayContext("josiane", opts?.now);
    base = `${JOSIANE_SYSTEM(today, memoryBlock)}\n\n${context}`;
    modeTools = [
      ...tools.filter((t) => CRUD_TOOL_NAMES.includes(t.function.name)),
      ...councilTools.filter(
        (t) =>
          t.function.name === "replan_week" ||
          PLAN_EDIT_TOOL_NAMES.includes(t.function.name)
      ),
    ];
  } else {
    // Agent individuel : persona générée depuis la config + contexte du jour.
    const [cfg, context] = await Promise.all([
      loadLifeConfig(),
      buildDayContext(mode, opts?.now),
    ]);
    base = `${CHAT_SYSTEM_BUILDERS[mode](cfg)}

Aujourd'hui : ${formatFullDate(today)}.

${context}

Préférences enregistrées de l'utilisateur :
${memoryBlock}`;
    modeTools = tools.filter((t) => READONLY_TOOL_NAMES.includes(t.function.name));
  }

  const system: LlmMessage = {
    role: "system",
    content: opts?.conversationContext ? base + opts.conversationContext : base,
  };

  const messages: LlmMessage[] = [
    system,
    ...history.map((m) => ({ role: m.role, content: m.content })),
  ];

  const ctx: ToolContext = { actions: [], request: history.filter(m => m.role === "user").at(-1)?.content };
  let changed = false;
  const MAX_TURNS = 6;
  // Durée totale : c'est elle que ressent l'utilisateur, pas celle d'un appel.
  // Chaque tour de boucle est un aller-retour LLM complet, et un outil comme
  // replan_week en déclenche 1 à 2 de plus à l'intérieur.
  const tStart = Date.now();

  try {
    for (let turn = 0; turn < MAX_TURNS; turn++) {
      const message = await llmChat({
        role: "small",
        messages,
        tools: modeTools,
        toolChoice: "auto",
        label: `chat:${mode}`,
        effort: chatEffort(),
      });

      messages.push(message);

      const toolCalls = message.tool_calls;
      if (!toolCalls || toolCalls.length === 0) {
        console.log(
          `[agent:${mode}] terminé en ${Math.round((Date.now() - tStart) / 1000)}s (${turn + 1} tour(s))`
        );
        return {
          reply: textOf(message) || "C'est fait !",
          actions: ctx.actions,
          changed,
          plan: ctx.plan,
        };
      }

      for (const call of toolCalls) {
        let args: Record<string, unknown> = {};
        try {
          args = JSON.parse(call.function.arguments || "{}");
        } catch {
          args = {};
        }
        const tTool = Date.now();
        const { result, changed: c } = await runTool(
          call.function.name,
          args,
          ctx
        );
        console.log(
          `[agent:${mode}] outil ${call.function.name} en ${Math.round((Date.now() - tTool) / 1000)}s`
        );
        if (c) changed = true;
        messages.push({
          role: "tool",
          tool_call_id: call.id,
          name: call.function.name,
          content: JSON.stringify(result),
        });
      }
    }
  } catch (err) {
    console.error("[agent] échec :", err);
    // Clé absente / provider mal configuré : le message porte déjà le nom de
    // la variable d'environnement à renseigner, quel que soit le fournisseur.
    if (err instanceof ConfigError) {
      return {
        reply: `⚠️ ${err.message} Puis relance le serveur.`,
        actions: ctx.actions,
        changed,
      };
    }
    let reply: string;
    if (err instanceof AgentOutputError) {
      reply = `❌ ${err.agent} n'a pas réussi à produire une réponse exploitable après ${err.attempts} tentatives. Réessaie — si ça persiste, son modèle est peut-être en difficulté.\nDétail : ${err.lastIssues.slice(0, 300)}`;
    } else if (err instanceof APIError) {
      reply = `❌ Erreur de l'API ${err.provider || "LLM"}${err.status ? ` (${err.status})` : ""} : ${err.message.slice(0, 300)}`;
    } else if (err instanceof ProvidallError) {
      reply = `❌ Appel LLM en échec (${err.provider || "?"}) : ${err.message.slice(0, 300)}`;
    } else {
      const msg = err instanceof Error ? err.message : String(err);
      reply = `❌ Erreur interne : ${msg.slice(0, 300)}`;
    }
    return {
      reply,
      actions: ctx.actions,
      changed,
      plan: ctx.plan,
    };
  }

  return {
    reply:
      "J'ai atteint la limite d'étapes. Voici ce que j'ai pu faire — reformule si besoin.",
    actions: ctx.actions,
    changed,
    plan: ctx.plan,
  };
}
