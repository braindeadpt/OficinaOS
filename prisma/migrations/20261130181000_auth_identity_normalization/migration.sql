-- Normaliza identificadores de login para o formato do Better Auth.
-- displayUsername preserva a forma escolhida para apresentação.
--
-- Política para colisões que só diferem nas maiúsculas: não há uma
-- escolha automática segura (sobretudo para email, que também é contacto),
-- por isso a migração aborta antes de escrever e indica as identidades que
-- precisam de resolução manual. Assim nunca deixa uma normalização parcial
-- nem renomeia contas sem decisão do proprietário.
DO $$
DECLARE
  collisions text;
BEGIN
  SELECT string_agg(format('%s (%s contas)', identity, account_count), '; ')
    INTO collisions
  FROM (
    SELECT lower("username") AS identity, count(*) AS account_count
    FROM "users"
    GROUP BY lower("username")
    HAVING count(*) > 1
    ORDER BY lower("username")
    LIMIT 10
  ) AS username_collisions;

  IF collisions IS NOT NULL THEN
    RAISE EXCEPTION 'Normalização de autenticação abortada: usernames em conflito por maiúsculas: %. Resolva manualmente estes duplicados, execute `bunx prisma migrate resolve --rolled-back 20261130181000_auth_identity_normalization` e só depois tente novamente o deploy.', collisions;
  END IF;
END $$;

DO $$
DECLARE
  collisions text;
BEGIN
  SELECT string_agg(format('%s (%s contas)', identity, account_count), '; ')
    INTO collisions
  FROM (
    SELECT lower("email") AS identity, count(*) AS account_count
    FROM "users"
    GROUP BY lower("email")
    HAVING count(*) > 1
    ORDER BY lower("email")
    LIMIT 10
  ) AS email_collisions;

  IF collisions IS NOT NULL THEN
    RAISE EXCEPTION 'Normalização de autenticação abortada: emails em conflito por maiúsculas: %. Resolva manualmente estes duplicados, execute `bunx prisma migrate resolve --rolled-back 20261130181000_auth_identity_normalization` e só depois tente novamente o deploy.', collisions;
  END IF;
END $$;

UPDATE "users"
SET
  "displayUsername" = COALESCE("displayUsername", "username"),
  "username" = lower("username")
WHERE "username" <> lower("username");

UPDATE "users"
SET "email" = lower("email")
WHERE "email" <> lower("email");
