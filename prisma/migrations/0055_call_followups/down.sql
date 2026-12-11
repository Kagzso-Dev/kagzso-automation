-- Reverse 0055_call_followups (run by hand; stop the API and worker first). Drops only the four tables 0055 added.
-- Settings → Interested leads still has its old interest fields (0055 never changed them), so Phase 1 / 2a code works
-- as before. Run this BEFORE 0054's and 0053's down.sql.
DROP TABLE IF EXISTS `followup_template_copies`;
DROP TABLE IF EXISTS `followup_listings`;
DROP TABLE IF EXISTS `followup_clients`;
DROP TABLE IF EXISTS `followup_industries`;
