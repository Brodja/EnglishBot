import { Injectable, Logger } from '@nestjs/common';
import { Dictionary } from '@prisma/client';
import { PrismaService } from '../prisma/prisma.service';
import { getLanguage, isLanguageCode } from '../languages';

export type DictionaryWithCount = Dictionary & { wordCount: number };

export const DICTIONARY_NAME_MAX = 40;

/**
 * Словники юзера. Кожен метод, що приймає dictionaryId, перевіряє, що словник належить юзеру:
 * id приходять з callback_data, а legacy-id (legacy_<telegramId>) легко вгадати.
 */
@Injectable()
export class DictionaryService {
  private readonly logger = new Logger(DictionaryService.name);

  constructor(private readonly prisma: PrismaService) {}

  async list(userId: bigint): Promise<DictionaryWithCount[]> {
    const dicts = await this.prisma.dictionary.findMany({
      where: { userId },
      orderBy: { createdAt: 'asc' },
      include: { _count: { select: { words: true } } },
    });
    return dicts.map(({ _count, ...d }) => ({ ...d, wordCount: _count.words }));
  }

  async get(userId: bigint, dictionaryId: string): Promise<Dictionary | null> {
    return this.prisma.dictionary.findFirst({ where: { id: dictionaryId, userId } });
  }

  async countWords(dictionaryId: string): Promise<number> {
    return this.prisma.word.count({ where: { dictionaryId } });
  }

  /**
   * Активний словник. Якщо activeDictionaryId порожній, але словники є —
   * робимо активним найновіший (страховка, щоб юзер ніколи не "застряг").
   */
  async getActive(userId: bigint): Promise<Dictionary | null> {
    const user = await this.prisma.user.findUnique({
      where: { telegramId: userId },
      include: { activeDictionary: true },
    });
    if (!user) return null;
    if (user.activeDictionary) return user.activeDictionary;

    const fallback = await this.prisma.dictionary.findFirst({
      where: { userId },
      orderBy: { createdAt: 'desc' },
    });
    if (fallback) await this.setActive(userId, fallback.id);
    return fallback;
  }

  async getActiveId(userId: bigint): Promise<string | null> {
    const user = await this.prisma.user.findUnique({
      where: { telegramId: userId },
      select: { activeDictionaryId: true },
    });
    return user?.activeDictionaryId ?? null;
  }

  async setActive(userId: bigint, dictionaryId: string | null): Promise<void> {
    await this.prisma.user.update({
      where: { telegramId: userId },
      data: { activeDictionaryId: dictionaryId },
    });
  }

  /** Створює словник і робить його активним. Назва за замовчуванням — назва мови, яку вчать. */
  async create(
    userId: bigint,
    data: { learnLang: string; nativeLang: string; sheetUrl: string },
  ): Promise<Dictionary> {
    this.assertLanguages(data.learnLang, data.nativeLang);
    const name = await this.uniqueName(userId, getLanguage(data.learnLang).name);

    const dict = await this.prisma.dictionary.create({
      data: { userId, name, ...data },
    });
    await this.setActive(userId, dict.id);
    this.logger.log(
      `Dictionary ${dict.id} created for ${userId}: ${data.learnLang}→${data.nativeLang}`,
    );
    return dict;
  }

  async rename(userId: bigint, dictionaryId: string, name: string): Promise<Dictionary | null> {
    const clean = name.trim().slice(0, DICTIONARY_NAME_MAX);
    if (!clean) return null;
    const res = await this.prisma.dictionary.updateMany({
      where: { id: dictionaryId, userId },
      data: { name: clean },
    });
    return res.count ? this.get(userId, dictionaryId) : null;
  }

  async setSheetUrl(userId: bigint, dictionaryId: string, sheetUrl: string): Promise<boolean> {
    const res = await this.prisma.dictionary.updateMany({
      where: { id: dictionaryId, userId },
      data: { sheetUrl },
    });
    return res.count > 0;
  }

  async setLanguages(
    userId: bigint,
    dictionaryId: string,
    learnLang: string,
    nativeLang: string,
  ): Promise<boolean> {
    this.assertLanguages(learnLang, nativeLang);
    const res = await this.prisma.dictionary.updateMany({
      where: { id: dictionaryId, userId },
      data: { learnLang, nativeLang },
    });
    return res.count > 0;
  }

  /**
   * Видаляє словник разом зі словами (каскад). Якщо він був активним —
   * активним стає найновіший з тих, що залишились (або жоден).
   */
  async delete(userId: bigint, dictionaryId: string): Promise<boolean> {
    return this.prisma.$transaction(async (tx) => {
      const dict = await tx.dictionary.findFirst({ where: { id: dictionaryId, userId } });
      if (!dict) return false;

      const user = await tx.user.findUnique({
        where: { telegramId: userId },
        select: { activeDictionaryId: true },
      });

      await tx.dictionary.delete({ where: { id: dictionaryId } });

      if (user?.activeDictionaryId === dictionaryId) {
        const next = await tx.dictionary.findFirst({
          where: { userId },
          orderBy: { createdAt: 'desc' },
        });
        await tx.user.update({
          where: { telegramId: userId },
          data: { activeDictionaryId: next?.id ?? null },
        });
      }
      this.logger.log(`Dictionary ${dictionaryId} deleted by ${userId}`);
      return true;
    });
  }

  private assertLanguages(learnLang: string, nativeLang: string) {
    if (!isLanguageCode(learnLang) || !isLanguageCode(nativeLang)) {
      throw new Error('Невідома мова');
    }
    if (learnLang === nativeLang) {
      throw new Error('Мова слів і мова перекладу мають відрізнятися');
    }
  }

  private async uniqueName(userId: bigint, base: string): Promise<string> {
    const rows = await this.prisma.dictionary.findMany({
      where: { userId },
      select: { name: true },
    });
    const existing = new Set(rows.map((d) => d.name));
    if (!existing.has(base)) return base;
    for (let i = 2; ; i++) {
      const candidate = `${base} ${i}`;
      if (!existing.has(candidate)) return candidate;
    }
  }
}
