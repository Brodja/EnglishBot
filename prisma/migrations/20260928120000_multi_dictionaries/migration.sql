-- Кілька словників (таблиць) на юзера + вибір мов.
-- Порядок важливий: спочатку створюємо словники й переносимо дані, і тільки потім видаляємо старі колонки.
-- Явна транзакція: prisma migrate deploy сам НЕ відкочує частково виконану міграцію
-- (перевірено), а тут є перенос даних — або все, або нічого.

BEGIN;

-- 1) Таблиця словників
CREATE TABLE "dictionaries" (
    "id" TEXT NOT NULL,
    "userId" BIGINT NOT NULL,
    "name" TEXT NOT NULL,
    "learnLang" TEXT NOT NULL,
    "nativeLang" TEXT NOT NULL,
    "sheetUrl" TEXT NOT NULL,
    "lastSyncAt" TIMESTAMP(3),
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "dictionaries_pkey" PRIMARY KEY ("id")
);
CREATE INDEX "dictionaries_userId_idx" ON "dictionaries"("userId");
ALTER TABLE "dictionaries" ADD CONSTRAINT "dictionaries_userId_fkey" FOREIGN KEY ("userId") REFERENCES "users"("telegramId") ON DELETE CASCADE ON UPDATE CASCADE;

-- 2) Бекфіл: кожен юзер з таблицею або словами отримує словник «Англійська» (en → uk).
--    id детермінований: legacy_<telegramId>.
INSERT INTO "dictionaries" ("id", "userId", "name", "learnLang", "nativeLang", "sheetUrl", "lastSyncAt", "updatedAt")
SELECT
    'legacy_' || u."telegramId"::text,
    u."telegramId",
    'Англійська',
    'en',
    'uk',
    COALESCE(u."googleSheetsUrl", ''),
    u."lastSyncAt",
    CURRENT_TIMESTAMP
FROM "users" u
WHERE u."googleSheetsUrl" IS NOT NULL
   OR EXISTS (SELECT 1 FROM "words" w WHERE w."userId" = u."telegramId");

-- 3) Активний словник юзера
ALTER TABLE "users" ADD COLUMN "activeDictionaryId" TEXT;
UPDATE "users" u
SET "activeDictionaryId" = d."id"
FROM "dictionaries" d
WHERE d."userId" = u."telegramId";
ALTER TABLE "users" ADD CONSTRAINT "users_activeDictionaryId_fkey" FOREIGN KEY ("activeDictionaryId") REFERENCES "dictionaries"("id") ON DELETE SET NULL ON UPDATE CASCADE;

-- 4) Слова переїжджають з юзера на словник (прогрес не чіпаємо)
ALTER TABLE "words" ADD COLUMN "dictionaryId" TEXT;
UPDATE "words" SET "dictionaryId" = 'legacy_' || "userId"::text;
ALTER TABLE "words" ALTER COLUMN "dictionaryId" SET NOT NULL;

ALTER TABLE "words" DROP CONSTRAINT "words_userId_fkey";
DROP INDEX "words_userId_learnedEn_passedEn_idx";
DROP INDEX "words_userId_learnedUk_passedUk_idx";
DROP INDEX "words_userId_learnedEn_reviewCountEn_idx";
DROP INDEX "words_userId_learnedUk_reviewCountUk_idx";
DROP INDEX "words_userId_english_key";
ALTER TABLE "words" DROP COLUMN "userId";

CREATE UNIQUE INDEX "words_dictionaryId_english_key" ON "words"("dictionaryId", "english");
CREATE INDEX "words_dictionaryId_learnedEn_passedEn_idx" ON "words"("dictionaryId", "learnedEn", "passedEn");
CREATE INDEX "words_dictionaryId_learnedUk_passedUk_idx" ON "words"("dictionaryId", "learnedUk", "passedUk");
CREATE INDEX "words_dictionaryId_learnedEn_reviewCountEn_idx" ON "words"("dictionaryId", "learnedEn", "reviewCountEn");
CREATE INDEX "words_dictionaryId_learnedUk_reviewCountUk_idx" ON "words"("dictionaryId", "learnedUk", "reviewCountUk");
ALTER TABLE "words" ADD CONSTRAINT "words_dictionaryId_fkey" FOREIGN KEY ("dictionaryId") REFERENCES "dictionaries"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- 5) Посилання і час синку тепер живуть у словнику
ALTER TABLE "users" DROP COLUMN "googleSheetsUrl",
DROP COLUMN "lastSyncAt";

COMMIT;
