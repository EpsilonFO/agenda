import { it, expect } from "vitest";
import { testConfig } from "./__fixtures__/testConfig";
import { weeklyDefaults, parseLifeConfig } from "./config";
import { WeekInputSchema } from "./contracts";
import { placeWeek } from "./josiane";
import type { PlanSession } from "./types";

const cfg = weeklyDefaults(testConfig);
const weekStart = "2026-12-07";
const plan = (overrides = {}) => placeWeek(cfg, { input: WeekInputSchema.parse({weekStart, overrides}), fixed: [] });
const minutes = (s: PlanSession) => (Date.parse(s.end) - Date.parse(s.start)) / 60000;

it("migre sans écrire sur les réglages existants et conserve les modifications", () => {
  expect(testConfig.work.projects).toBeUndefined();
  expect(cfg.sport.activities.some(a => a.id === "salle")).toBe(false);
  const custom = structuredClone(cfg);
  custom.work.projects![0].target = 7;
  expect(weeklyDefaults(parseLifeConfig(custom))).toEqual(custom);
  custom.work.projects![0].target = 13;
  expect(() => parseLifeConfig(custom)).toThrow();
});

it("planifie une semaine d’hiver complète, sans Monumia", async () => {
  const { sessions, violations } = await plan();
  expect(violations.filter(v => v.severity === "error")).toEqual([]);
  expect(sessions.filter(s => s.category === "monumia")).toHaveLength(0);
  expect(sessions.filter(s => s.category === "delos").map(minutes)).toEqual([240,240,240]);
  expect(sessions.filter(s => s.title === "Jevstral").map(minutes)).toEqual([240]);
  const swimming = sessions.filter(s => s.activityId === "natation");
  expect(swimming.map(minutes)).toEqual([45,45]);
  expect(swimming.some(s => s.start === "2026-12-10T18:00:00")).toBe(true);
  const runs = sessions.filter(s => s.activityId === "course");
  expect(runs.map(minutes)).toEqual([50,50]);
  for (const run of runs) {
    expect(run.start.slice(11,16) >= "09:00" && run.end.slice(11,16) <= "17:00").toBe(true);
    expect(sessions.some(s => s.start >= run.end && Date.parse(s.start) - Date.parse(run.end) < 900000)).toBe(false);
  }
});

it("applique les demandes à une seule semaine", async () => {
  const {sessions} = await plan({projectHours:{jevstral:8},monumiaMinHours:3});
  expect(sessions.filter(s => s.title === "Jevstral").reduce((sum, s) => sum + minutes(s), 0)).toBe(480);
  expect(sessions.filter(s => s.category === "monumia").map(minutes)).toEqual([180]);
  expect(cfg.work.projects![0].target).toBe(4);
  expect(cfg.work.monumia.minHoursPerWeek).toBe(0);
  await expect(plan({projectHours:{jevstral:13}})).rejects.toThrow("maximum");
});

it("réserve la douche avant le repas lors d’une course à midi", async () => {
  const input = WeekInputSchema.parse({weekStart, decisions: {
    sport: [{activityId:"course", date:weekStart, moment:"midi"}],
  }});
  const local = structuredClone(cfg);
  local.work.delos.presentielHalfDaysPerWeek = 0;
  delete local.work.delos.remote;
  const { sessions } = await placeWeek(local, {input, fixed: [
    {id:"cours", title:"Cours", start:weekStart+"T09:00:00", end:weekStart+"T12:00:00"},
  ]});
  const run = sessions.find(s => s.start.startsWith(weekStart) && s.activityId === "course")!;
  const lunch = sessions.find(s => s.start.startsWith(weekStart) && s.category === "repas")!;
  expect(run.start.slice(11,16)).toBe("12:15");
  expect(Date.parse(lunch.start) - Date.parse(run.end)).toBeGreaterThanOrEqual(900000);
});

it("déduit le travail Jevstral déjà inscrit", async () => {
  const input = WeekInputSchema.parse({weekStart});
  const {sessions} = await placeWeek(cfg, {input, fixed:[
    {id:"j",title:"Jevstral",start:weekStart+"T09:00:00",end:weekStart+"T11:00:00"},
  ]});
  expect(sessions.filter(s => s.title === "Jevstral").map(minutes)).toEqual([120]);
});

it("préserve le présentiel, les déplacements et les créneaux de fac", () => {
  expect(cfg.work.delos).toMatchObject({
    ...testConfig.work.delos, presentielHalfDaysPerWeek: 2, remote: { hoursPerWeek: 4 },
  });
  expect(cfg.interClusterTravel).toEqual(testConfig.interClusterTravel);
  expect(cfg.sport.activities.find(a => a.id === "natation")?.fixedSlot)
    .toEqual(testConfig.sport.activities.find(a => a.id === "natation")?.fixedSlot);
  expect(cfg.work.previewWeek).toBe(true);
});

it("réserve une heure ponctuelle de Monumia sans ajouter de marge", async () => {
  const {sessions, violations} = await plan({monumiaMinHours:1,projectHours:{jevstral:0}});
  expect(sessions.filter(s => s.category === "monumia").map(minutes)).toEqual([60]);
  expect(sessions.some(s => s.title === "Jevstral")).toBe(false);
  expect(violations.filter(v => v.severity === "error")).toEqual([]);
});

it("conserve une séance de chaque discipline avec un plafond de deux", async () => {
  const {sessions} = await plan({sportSessionsMax:2});
  expect(sessions.filter(s => s.category === "sport").map(s => s.activityId).sort())
    .toEqual(["course","natation"]);
});

it("place six heures de Jevstral en continu quand un créneau le permet", async () => {
  const { sessions, violations } = await plan({ projectHours: { jevstral: 6 } });
  expect(sessions.filter(s => s.title === "Jevstral").map(minutes)).toEqual([360]);
  expect(violations.filter(v => v.severity === "error")).toEqual([]);
});
