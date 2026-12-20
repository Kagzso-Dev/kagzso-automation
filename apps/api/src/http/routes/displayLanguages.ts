// Is the language switcher released to everyone (DISPLAY_LANGUAGES_RELEASED, default false)? UI only.
//
//   GET /api/display-languages   → { released: boolean }   any signed-in user
//
// Reads one switch and nothing else. The web app shows admins the switcher either way.

import { Router } from "express";
import { areDisplayLanguagesReleased } from "../../config/displayLanguages.js";
import { authRequired } from "../middleware/auth.js";

export const displayLanguagesRouter = Router();

displayLanguagesRouter.get("/", authRequired, (_req, res) => {
  res.json({ released: areDisplayLanguagesReleased() });
});
