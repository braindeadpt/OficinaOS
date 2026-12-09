# syntax=docker/dockerfile:1

# ── deps: dependências completas para compilar o frontend e gerar o Prisma Client
FROM oven/bun:1.4.4 AS deps
WORKDIR /app
COPY package.json bun.lock ./
RUN bun install --frozen-lockfile

# ── build: artefactos de runtime (dist + generated)
FROM deps AS build
COPY . .
# prisma.config.ts exige DATABASE_URL em build-time (não liga à DB, só valida)
RUN DATABASE_URL="postgresql://build:build@localhost:5432/build" bun run build

# ── runtime: só o necessário para `start:prod`
FROM oven/bun:1.4.4-slim AS runtime
WORKDIR /app
ENV NODE_ENV=production

# Dependências de produção. `prisma` é dependency real: o arranque corre
# `prisma migrate deploy` através de `db:migrate-deploy`.
COPY package.json bun.lock ./
COPY prisma.config.ts ./
# Os aliases @shared/@generated são resolvidos pelo Bun a partir deste tsconfig.
COPY tsconfig.json ./
# `--ignore-scripts` evita o `prepare` do Husky (devDependency ausente em
# produção); os artefactos nativos/gerados necessários já vêm do build.
# `--omit=peer` evita arrastar peers opcionais de ferramentas (vitest/vite,
# React para o Prisma Studio, TypeScript) que não são usadas pelo servidor.
RUN bun install --frozen-lockfile --production --ignore-scripts --omit=dev --omit=optional --omit=peer \
 && bun node_modules/@prisma/engines/scripts/postinstall.js

# O servidor corre TypeScript diretamente com Bun. Estas árvores são o que o
# arranque usa: rotas/scripts em server/, tipos e catálogo em shared/, schema
# e migrações do Prisma, e os JSON de i18n importados por serviços servidor.
COPY prisma ./prisma
COPY server ./server
COPY scripts/demo-reset.ts ./scripts/demo-reset.ts
COPY shared ./shared
COPY src/i18n/locales ./src/i18n/locales
COPY --from=build /app/generated ./generated
COPY --from=build /app/dist ./dist

EXPOSE 4000 4443

# /app/uploads é o write-path do named volume. O entrypoint começa como
# root para corrigir ownership de volumes criados pela imagem antiga (root)
# e só depois baixa para o utilizador não-root — `USER bun` direto partia
# uploads em instalações existentes.
RUN mkdir -p /app/uploads /app/lan-https && chown -R bun:bun /app/uploads /app/lan-https
COPY docker-entrypoint.sh /usr/local/bin/docker-entrypoint.sh
RUN chmod +x /usr/local/bin/docker-entrypoint.sh

ENTRYPOINT ["docker-entrypoint.sh"]
CMD ["bun", "run", "start:prod"]
