-- Normaliza identificadores de login para o formato do Better Auth.
-- displayUsername preserva a forma escolhida para apresentação.
UPDATE "users"
SET
  "displayUsername" = COALESCE("displayUsername", "username"),
  "username" = lower("username")
WHERE "username" <> lower("username");

UPDATE "users"
SET "email" = lower("email")
WHERE "email" <> lower("email");
