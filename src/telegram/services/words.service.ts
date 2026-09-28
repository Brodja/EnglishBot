import { Injectable, Logger } from '@nestjs/common';
import { Dictionary, Word } from '@prisma/client';
import { PrismaService } from '../../prisma/prisma.service';
import { getLanguage } from '../../languages';

/**
 * Напрямок тренування (назви історичні, лишені для сумісності з callback_data у старих повідомленнях):
 *  'en' — показуємо слово мовою, яку вчать, згадуємо переклад
 *  'uk' — показуємо переклад, згадуємо слово
 */
export type LearningMode = 'en' | 'uk';

/** Підпис напрямку для словника, напр. 🇩🇰 → 🇺🇦. */
export function directionLabel(dict: Dictionary, mode: LearningMode, sep = ' → '): string {
  const learn = getLanguage(dict.learnLang).flag;
  const native = getLanguage(dict.nativeLang).flag;
  return mode === 'en' ? `${learn}${sep}${native}` : `${native}${sep}${learn}`;
}

export interface WordStats {
  total: number;
  learnedEn: number;
  learnedUk: number;
  passedInCurrentEnCycle: number;
  passedInCurrentUkCycle: number;
  notLearnedEn: number;
  notLearnedUk: number;
}

const FIELDS = {
  en: { passed: 'passedEn', learned: 'learnedEn', review: 'reviewCountEn' },
  uk: { passed: 'passedUk', learned: 'learnedUk', review: 'reviewCountUk' },
} as const;

export interface ReviewStats {
  learnedEn: number;
  learnedUk: number;
  /** Скільки вивчених слів ще не пройдено в поточному колі повторення (reviewCount = 0). */
  remainingEn: number;
  remainingUk: number;
}

@Injectable()
export class WordsService {
  private readonly logger = new Logger(WordsService.name);

  constructor(private readonly prisma: PrismaService) {}

  /**
   * Випадкове слово з тих, що не вивчені у цьому напрямку і ще не пройдені в поточному циклі.
   * Коли всі непройдені вичерпались — скидаємо passed-мітку і починаємо нове коло.
   * cycleReset=true означає, що це слово вже з нового кола (усі попередні пройдено).
   */
  async getRandomWord(
    dict: Dictionary,
    mode: LearningMode,
  ): Promise<{ word: Word; cycleReset: boolean; done: number; total: number }> {
    const dictionaryId = dict.id;
    const { passed: passedField, learned: learnedField } = FIELDS[mode];

    const availableWhere = {
      dictionaryId,
      [learnedField]: false,
      [passedField]: false,
    };

    let count = await this.prisma.word.count({ where: availableWhere });
    let cycleReset = false;

    if (count === 0) {
      const totalNotLearned = await this.prisma.word.count({
        where: { dictionaryId, [learnedField]: false },
      });

      if (totalNotLearned === 0) {
        throw new Error(
          `Немає слів для напрямку "${directionLabel(dict, mode)}". ` +
            `Натисніть "🔄 Синхронізувати" або зніміть мітки "вивчено".`,
        );
      }

      this.logger.log(`Скидаємо цикл ${mode} для словника ${dictionaryId}`);
      await this.prisma.word.updateMany({
        where: { dictionaryId, [learnedField]: false },
        data: { [passedField]: false },
      });

      count = totalNotLearned;
      cycleReset = true;
    }

    const skip = Math.floor(Math.random() * count);
    const word = await this.prisma.word.findFirst({
      where: availableWhere,
      skip,
    });

    if (!word) {
      throw new Error('Не вдалося знайти слово');
    }

    await this.prisma.word.update({
      where: { id: word.id },
      data: { [passedField]: true },
    });

    // Прогрес у поточному колі: скільки пройдено (разом із цим словом) з усіх не-вивчених.
    const [done, total] = await Promise.all([
      this.prisma.word.count({
        where: { dictionaryId, [learnedField]: false, [passedField]: true },
      }),
      this.prisma.word.count({
        where: { dictionaryId, [learnedField]: false },
      }),
    ]);

    return { word, cycleReset, done, total };
  }

  /**
   * Вивчене слово в напрямку, у якому його показали.
   * EN-напрямок і UK-напрямок незалежні.
   */
  async markLearned(wordId: string, mode: LearningMode): Promise<Dictionary> {
    const { learned: learnedField } = FIELDS[mode];
    const word = await this.prisma.word.update({
      where: { id: wordId },
      data: { [learnedField]: true },
      include: { dictionary: true },
    });
    return word.dictionary;
  }

  /**
   * Знімає мітку "вивчено" з обох напрямків — слово знову потрапить у навчання.
   */
  async unmarkLearned(wordId: string): Promise<string> {
    const word = await this.prisma.word.update({
      where: { id: wordId },
      data: { learnedEn: false, learnedUk: false },
      select: { dictionaryId: true },
    });
    return word.dictionaryId;
  }

  /**
   * Знімає "вивчено" з усіх слів словника (обидва напрямки).
   */
  async clearAllLearned(dictionaryId: string): Promise<number> {
    const result = await this.prisma.word.updateMany({
      where: {
        dictionaryId,
        OR: [{ learnedEn: true }, { learnedUk: true }],
      },
      data: { learnedEn: false, learnedUk: false },
    });
    return result.count;
  }

  /**
   * Список усіх слів, які вивчені хоч в одному напрямку.
   */
  async getLearnedWords(dictionaryId: string): Promise<Word[]> {
    return this.prisma.word.findMany({
      where: {
        dictionaryId,
        OR: [{ learnedEn: true }, { learnedUk: true }],
      },
      orderBy: { english: 'asc' },
    });
  }

  /**
   * Випадкове вивчене слово, яке ще не пройдене в поточному колі повторення (reviewCount = 0).
   * Коли всі вивчені слова пройдені — скидаємо лічильники на 0 і починаємо нове коло.
   * cycleReset=true означає, що це слово вже з нового кола (усі попередні пройдено).
   */
  async getReviewWord(
    dict: Dictionary,
    mode: LearningMode,
  ): Promise<{ word: Word; cycleReset: boolean; done: number; total: number }> {
    const dictionaryId = dict.id;
    const { learned: learnedField, review: countField } = FIELDS[mode];

    const availableWhere = {
      dictionaryId,
      [learnedField]: true,
      [countField]: 0,
    };

    let count = await this.prisma.word.count({ where: availableWhere });
    let cycleReset = false;

    if (count === 0) {
      const totalLearned = await this.prisma.word.count({
        where: { dictionaryId, [learnedField]: true },
      });

      if (totalLearned === 0) {
        throw new Error(
          `Немає вивчених слів у напрямку "${directionLabel(dict, mode)}". ` +
            `Спочатку повчіть їх у меню навчання.`,
        );
      }

      this.logger.log(`Скидаємо коло повторення ${mode} для словника ${dictionaryId}`);
      await this.prisma.word.updateMany({
        where: { dictionaryId, [learnedField]: true },
        data: { [countField]: 0 },
      });

      count = totalLearned;
      cycleReset = true;
    }

    const skip = Math.floor(Math.random() * count);
    const word = await this.prisma.word.findFirst({ where: availableWhere, skip });

    if (!word) {
      throw new Error('Не вдалося знайти слово для повторення');
    }

    // Прогрес кола повторення: скільки вже повторено (reviewCount>0) з усіх вивчених.
    const [done, total] = await Promise.all([
      this.prisma.word.count({
        where: { dictionaryId, [learnedField]: true, [countField]: { gt: 0 } },
      }),
      this.prisma.word.count({
        where: { dictionaryId, [learnedField]: true },
      }),
    ]);

    return { word, cycleReset, done, total };
  }

  async markReviewed(wordId: string, mode: LearningMode): Promise<void> {
    const { review: countField } = FIELDS[mode];
    await this.prisma.word.update({
      where: { id: wordId },
      data: { [countField]: { increment: 1 } },
    });
  }

  async getReviewStats(dictionaryId: string): Promise<ReviewStats> {
    const [learnedEn, learnedUk, remainingEn, remainingUk] = await Promise.all([
      this.prisma.word.count({ where: { dictionaryId, learnedEn: true } }),
      this.prisma.word.count({ where: { dictionaryId, learnedUk: true } }),
      this.prisma.word.count({
        where: { dictionaryId, learnedEn: true, reviewCountEn: 0 },
      }),
      this.prisma.word.count({
        where: { dictionaryId, learnedUk: true, reviewCountUk: 0 },
      }),
    ]);
    return { learnedEn, learnedUk, remainingEn, remainingUk };
  }

  async getStats(dictionaryId: string): Promise<WordStats> {
    const [total, learnedEn, learnedUk, passedEn, passedUk] = await Promise.all([
      this.prisma.word.count({ where: { dictionaryId } }),
      this.prisma.word.count({ where: { dictionaryId, learnedEn: true } }),
      this.prisma.word.count({ where: { dictionaryId, learnedUk: true } }),
      this.prisma.word.count({
        where: { dictionaryId, learnedEn: false, passedEn: true },
      }),
      this.prisma.word.count({
        where: { dictionaryId, learnedUk: false, passedUk: true },
      }),
    ]);

    return {
      total,
      learnedEn,
      learnedUk,
      passedInCurrentEnCycle: passedEn,
      passedInCurrentUkCycle: passedUk,
      notLearnedEn: total - learnedEn,
      notLearnedUk: total - learnedUk,
    };
  }
}
