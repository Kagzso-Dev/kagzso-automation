// Contact genders (domain/genderGuess.ts). ADMIN and EDITOR, as the contact forms; LinkedIn Outreach is ADMIN only.
//
//   PATCH /api/gender/:list/:id   { gender } → set by hand in a contact list: "manual" from now on, never guessed again
//   POST  /api/gender/guess       { names } → the import preview's guesses, up to 50 names. Nothing is saved on a contact.
//                                 A name without an answer (AI off or failed) is null: the import goes on without it.
//
// list: voicecall | whatsapp | email | linkedin_inbox | linkedin_assistant. Off features answer 404.

import { Router } from "express";
import { rateLimit } from "express-rate-limit";
import { z } from "zod";
import { AI_CALL_CONTACT_GENDERS, GENDER_GUESS_BATCH } from "@dispatch/shared";
import { aiCallsConfig } from "../../config/aiCalls.js";
import { isAutomationEnabled } from "../../config/automation.js";
import { isLinkedInAssistantEnabled } from "../../config/linkedinAssistant.js";
import { isLinkedInInboxEnabled } from "../../config/linkedinInbox.js";
import { GENDER_LISTS, guessGenders, isGenderGuessOn, nameKey, savedGender, setGenderByHand, type GenderList } from "../../domain/genderGuess.js";
import { authRequired, requireRole } from "../middleware/auth.js";
import { forbidden, notFound, wrap } from "../errors.js";

export const genderRouter = Router();
genderRouter.use(authRequired, requireRole("ADMIN", "EDITOR"));
genderRouter.use(
  rateLimit({
    windowMs: 60_000,
    limit: 240,
    standardHeaders: true,
    keyGenerator: (req) => req.user?.id ?? req.ip ?? "anon",
    message: { error: "Too many requests — wait a minute and try again.", code: "rate_limited" },
  }),
);

const isOn = (list: GenderList): boolean => {
  if (list === "voicecall") return aiCallsConfig.enabled;
  if (list === "linkedin_inbox") return isAutomationEnabled() && isLinkedInInboxEnabled();
  if (list === "linkedin_assistant") return isAutomationEnabled() && isLinkedInAssistantEnabled();
  return true;
};

const params = z.object({ list: z.enum(GENDER_LISTS), id: z.string().min(1).max(191) });
const genderBody = z.object({ gender: z.enum(AI_CALL_CONTACT_GENDERS) }).strict();

genderRouter.patch(
  "/:list/:id",
  wrap(async (req, res) => {
    const p = params.safeParse(req.params);
    if (!p.success || !isOn(p.data.list)) throw notFound("Contact list");
    const { list, id } = p.data;
    if (list === "linkedin_assistant" && req.user!.role !== "ADMIN") throw forbidden();
    const { gender } = genderBody.parse(req.body);
    if (!(await setGenderByHand(list, id, gender))) throw notFound("Contact");
    res.json({ gender, genderSource: "manual", genderConfidence: null });
  }),
);

const guessBody = z.object({ names: z.array(z.string().max(400)).min(1).max(GENDER_GUESS_BATCH) }).strict();

genderRouter.post(
  "/guess",
  wrap(async (req, res) => {
    const { names } = guessBody.parse(req.body);
    const { guesses, failed } = await guessGenders(names, { budgetMs: 60_000 });
    res.json({
      available: isGenderGuessOn() && !failed,
      results: names.map((n) => {
        const g = guesses.get(nameKey(n));
        return g ? { gender: savedGender(g), confidence: g.confidence } : null;
      }),
    });
  }),
);
