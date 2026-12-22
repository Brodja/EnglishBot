import { Injectable, Logger } from '@nestjs/common';
import { PrismaService } from '../../prisma/prisma.service';
import { GoogleSheetsService } from '../../google-sheets/google-sheets.service';

export interface SyncResult {
  added: number;
  updated: number;
  removed: number;
  total: number;
  /** Слова, що повторюються в таблиці (кожне один раз, у порядку першої появи). */
  duplicates: string[];
}

@Injectable()
export class SyncService {
  private readonly logger = new Logger(SyncService.name);

  constructor(
    private readonly prisma: PrismaService,
    private readonly googleSheetsService: GoogleSheetsService,
  ) {}

  /**
   * Синхронізує слова одного словника з його Google Sheets таблицею.
   *  - INSERT: слова, яких ще нема в словнику
   *  - UPDATE: переклад або транскрипція змінились
   *  - DELETE: слово зникло з таблиці (або має маркер "вивчено" в колонці F — фільтр у GoogleSheetsService)
   * Прогрес (passed/learned/review) збережених слів НЕ скидається.
   */
  async syncWords(dictionaryId: string): Promise<SyncResult> {
    const dictionary = await this.prisma.dictionary.findUnique({
      where: { id: dictionaryId },
    });
    if (!dictionary) {
      throw new Error('Словник не знайдено.');
    }
    if (!dictionary.sheetUrl) {
      throw new Error('У словника немає посилання на таблицю. Додай його в «📂 Мої словники».');
    }

    this.logger.log(`Sync dictionary ${dictionaryId} (user ${dictionary.userId})`);

    const sheetRows = await this.googleSheetsService.extractWordsFromSheet(dictionary.sheetUrl);

    // Нормалізуємо: lowercase + trim. english виступає унікальним ключем у межах словника.
    type SheetWord = { english: string; translation: string; transcription: string | null };
    const sheetMap = new Map<string, SheetWord>();
    const repeatedKeys = new Set<string>();
    for (const row of sheetRows) {
      const key = row.english.toLowerCase().trim();
      if (!key) continue;
      if (sheetMap.has(key)) repeatedKeys.add(key);
      sheetMap.set(key, {
        english: key,
        translation: row.translation,
        transcription: row.transcription ?? null,
      });
    }
    // Порядок ключів Map — порядок першої появи слова, а не виявлення повтору.
    const duplicates = [...sheetMap.keys()].filter((key) => repeatedKeys.has(key));

    const existing = await this.prisma.word.findMany({
      where: { dictionaryId },
      select: { id: true, english: true, translation: true, transcription: true },
    });
    const existingMap = new Map(existing.map((w) => [w.english, w]));

    const toCreate: SheetWord[] = [];
    const toUpdate: { id: string; translation: string; transcription: string | null }[] = [];
    const toDelete: string[] = [];

    for (const [key, sw] of sheetMap) {
      const ex = existingMap.get(key);
      if (!ex) {
        toCreate.push(sw);
      } else if (
        ex.translation !== sw.translation ||
        ex.transcription !== sw.transcription
      ) {
        toUpdate.push({
          id: ex.id,
          translation: sw.translation,
          transcription: sw.transcription,
        });
      }
    }
    for (const [key, ex] of existingMap) {
      if (!sheetMap.has(key)) toDelete.push(ex.id);
    }

    await this.prisma.$transaction(async (tx) => {
      if (toCreate.length) {
        await tx.word.createMany({
          data: toCreate.map((w) => ({
            dictionaryId,
            english: w.english,
            translation: w.translation,
            transcription: w.transcription,
          })),
        });
      }
      for (const u of toUpdate) {
        await tx.word.update({
          where: { id: u.id },
          data: { translation: u.translation, transcription: u.transcription },
        });
      }
      if (toDelete.length) {
        await tx.word.deleteMany({ where: { id: { in: toDelete } } });
      }
      await tx.dictionary.update({
        where: { id: dictionaryId },
        data: { lastSyncAt: new Date() },
      });
    });

    const result: SyncResult = {
      added: toCreate.length,
      updated: toUpdate.length,
      removed: toDelete.length,
      total: sheetMap.size,
      duplicates,
    };

    this.logger.log(
      `Sync done for dictionary ${dictionaryId}: +${result.added} ~${result.updated} -${result.removed}, total ${result.total}`,
    );

    return result;
  }
}
