-- Item 7: biological sex for the Mifflin-St Jeor formula (+5 male, -161 female).
-- NULL = unknown (older profiles): the app keeps the +5 formula and addresses the user in masculine Hebrew.
-- Apply once to an existing DB (see docs/README.md > Migrations). A fresh `npm run seed` already includes it.
ALTER TABLE user_settings ADD COLUMN sex ENUM('male', 'female') NULL AFTER height;
