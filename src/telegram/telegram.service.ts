import { Injectable, Logger, OnModuleInit } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { Telegraf, session } from 'telegraf';
import { Dictionary, Word } from '@prisma/client';
import { BotContext } from './interfaces/bot-context.interface';
import { UserService } from '../user/user.service';
import { GoogleSheetsService } from '../google-sheets/google-sheets.service';
import { WordsService, LearningMode, directionLabel } from './services/words.service';
import { SyncService, SyncResult } from './services/sync.service';
import { FeedbackService, FeedbackRateLimitError } from '../feedback/feedback.service';
import { AnnouncementService } from '../announcement/announcement.service';
import {
  DictionaryService,
  DictionaryWithCount,
  DICTIONARY_NAME_MAX,
} from '../dictionary/dictionary.service';
import { LANGUAGES, getLanguage, getLanguageByFlag } from '../languages';
import {
  mainMenuKeyboard,
  learningMenuKeyboard,
  learnedWordsKeyboard,
  reviewMenuKeyboard,
  DICTIONARIES_BUTTON,
  REVIEW_PREFIX,
} from './keyboards/main-menu.keyboard';
import {
  HELP_TEXT,
  getChangelogPage,
  formatAnnouncementChunks,
} from './changelog';

type InlineKeyboard = { text: string; callback_data: string }[][];
type View = { text: string; keyboard: InlineKeyboard };

/** Максимум словників на юзера. */
const MAX_DICTIONARIES = 10;

/** Скільки повторюваних слів показувати після синхронізації та до якої довжини обрізати кожне. */
const MAX_SHOWN_DUPLICATES = 10;
const MAX_DUPLICATE_WORD_LENGTH = 50;

/** Підписи кнопок напрямку зі старої (до-словникової) клавіатури — можуть лишатись у юзерів. */
const LEGACY_DIRECTION_LABELS = ['Англійське', 'Український'];

const NO_PREVIEW = { link_preview_options: { is_disabled: true } } as const;

@Injectable()
export class TelegramService implements OnModuleInit {
  private readonly logger = new Logger(TelegramService.name);
  private readonly bot: Telegraf<BotContext>;

  private escapeMarkdownV2(text: string): string {
    return text.replace(/[_*[\]()~`>#+\-=|{}.!]/g, '\\$&');
  }

  private readonly adminIds: ReadonlySet<string>;

  constructor(
    private readonly configService: ConfigService,
    private readonly userService: UserService,
    private readonly googleSheetsService: GoogleSheetsService,
    private readonly wordsService: WordsService,
    private readonly syncService: SyncService,
    private readonly feedbackService: FeedbackService,
    private readonly announcementService: AnnouncementService,
    private readonly dictionaryService: DictionaryService,
  ) {
    const token = this.configService.get<string>('telegram.apiKey');
    if (!token) {
      throw new Error('Telegram API key is not provided');
    }
    this.adminIds = new Set(this.configService.get<string[]>('admin.telegramIds') ?? []);
    this.bot = new Telegraf<BotContext>(token);
    this.bot.use(session());
    this.setupBotHandlers();
  }

  private isAdmin(telegramId: bigint): boolean {
    return this.adminIds.has(telegramId.toString());
  }

  private mainMenu(ctx: BotContext) {
    return mainMenuKeyboard(this.isAdmin(BigInt(ctx.from.id)));
  }

  async onModuleInit() {
    try {
      await this.bot.launch();
      this.logger.log('🤖 Telegram bot started successfully');
    } catch (error) {
      this.logger.error('Failed to start Telegram bot:', error);
    }
  }

  async onApplicationShutdown() {
    this.bot.stop();
    this.logger.log('Telegram bot stopped');
  }

  private setupBotHandlers() {
    this.bot.start(async (ctx) => {
      const u = ctx.from;
      if (!u) return;

      await this.userService.upsertUser({
        telegramId: BigInt(u.id),
        firstName: u.first_name,
        lastName: u.last_name,
        username: u.username,
      });

      await ctx.reply(
        `Привіт, ${u.first_name}! 👋\n\n` +
          `Я бот для вивчення слів з Google Sheets: англійська, датська чи будь-яка інша мова.\n\n` +
          `Натисни «${DICTIONARIES_BUTTON}» → «➕ Додати словник», обери мови і надішли посилання на таблицю — і можна вчитися!`,
        this.mainMenu(ctx),
      );
    });

    this.bot.hears('📚 Навчання', async (ctx) => {
      const dict = await this.requireActiveDictionary(ctx);
      if (!dict) return;
      await this.sendLearningMenu(ctx, dict);
    });

    // '🔗 Моя таблиця' — стара кнопка, може лишатись у клавіатурі юзерів після оновлення.
    this.bot.hears([DICTIONARIES_BUTTON, '🔗 Моя таблиця'], async (ctx) => {
      ctx.session = {};
      const view = await this.buildDictionaryList(BigInt(ctx.from.id));
      await ctx.reply(view.text, { reply_markup: { inline_keyboard: view.keyboard } });
    });

    this.bot.hears('🔄 Синхронізувати', async (ctx) => {
      const dict = await this.requireActiveDictionary(ctx);
      if (!dict) return;
      await this.syncWithStatus(ctx, dict, `🔄 Синхронізую «${dict.name}»...`);
    });

    this.bot.hears('🔁 Повторення', async (ctx) => {
      const dict = await this.requireActiveDictionary(ctx);
      if (!dict) return;
      await this.sendReviewMenu(ctx, dict);
    });

    this.bot.hears('📚 Вивчені', async (ctx) => {
      const dict = await this.requireActiveDictionary(ctx);
      if (!dict) return;
      const learned = await this.wordsService.getLearnedWords(dict.id);
      await ctx.reply(
        `📚 Вивчені слова · ${this.dictTitle(dict)}\n\nУ словнику ${learned.length} вивчених слів`,
        learnedWordsKeyboard(),
      );
    });

    this.bot.hears('📋 Усі вивчені', async (ctx) => {
      const dict = await this.requireActiveDictionary(ctx);
      if (!dict) return;
      const learned = await this.wordsService.getLearnedWords(dict.id);
      if (learned.length === 0) {
        await ctx.reply('📋 У цьому словнику немає вивчених слів', learnedWordsKeyboard());
        return;
      }
      const text = learned
        .map((w, i) => `${i + 1}. ${this.learnedLabel(w, dict)} — ${w.translation}`)
        .join('\n');
      const l = getLanguage(dict.learnLang).flag;
      const n = getLanguage(dict.nativeLang).flag;
      await ctx.reply(
        `📋 Вивчені слова «${dict.name}» (${learned.length}):\n` +
          `${l} = тільки ${l}→${n}, ${n} = тільки ${n}→${l}, ${l}${n} = обидва напрямки\n\n${text}`,
        learnedWordsKeyboard(),
      );
    });

    this.bot.hears('🗑️ Видалити', async (ctx) => {
      const dict = await this.requireActiveDictionary(ctx);
      if (!dict) return;
      const learned = await this.wordsService.getLearnedWords(dict.id);
      if (learned.length === 0) {
        await ctx.reply(
          '📋 У цьому словнику немає вивчених слів для видалення',
          learnedWordsKeyboard(),
        );
        return;
      }
      await ctx.reply('🗑️ Виберіть слова для видалення:', {
        reply_markup: { inline_keyboard: this.buildLearnedRemoveKeyboard(learned, dict) },
      });
    });

    this.bot.hears('⬅️ До навчання', async (ctx) => {
      const dict = await this.requireActiveDictionary(ctx);
      if (!dict) return;
      await this.sendLearningMenu(ctx, dict);
    });

    this.bot.hears('⬅️ Назад', async (ctx) => {
      await ctx.reply('Головне меню:', this.mainMenu(ctx));
    });

    this.bot.hears('ℹ️ Допомога', async (ctx) => {
      await ctx.reply(HELP_TEXT, this.mainMenu(ctx));
    });

    this.bot.hears('📝 Оновлення', async (ctx) => {
      const page = getChangelogPage(0);
      await ctx.reply(page.text, {
        reply_markup: { inline_keyboard: this.buildChangelogNav(page) },
      });
    });

    this.bot.hears('📬 Зворотний зв\'язок', async (ctx) => {
      await ctx.reply(
        '📨 Напишіть ваше повідомлення (баг чи побажання).\n\n' +
          'Воно піде розробнику. Обмеження — 1 повідомлення на годину.',
      );
      ctx.session = { awaitingFeedback: true };
    });

    this.bot.hears('📥 Повідомлення', async (ctx) => {
      if (!this.isAdmin(BigInt(ctx.from.id))) {
        await ctx.reply('❌ Це адмін-функція.', this.mainMenu(ctx));
        return;
      }
      await ctx.reply(await this.formatFeedbackList(), this.mainMenu(ctx));
    });

    this.bot.hears('📢 Анонсувати', async (ctx) => {
      if (!this.isAdmin(BigInt(ctx.from.id))) {
        await ctx.reply('❌ Це адмін-функція.', this.mainMenu(ctx));
        return;
      }
      const entries = await this.announcementService.findAllPending();
      if (entries.length === 0) {
        await ctx.reply(
          '✅ Усі анонси вже розіслано. Додай новий запис з `announce: true` у changelog.ts.',
          this.mainMenu(ctx),
        );
        return;
      }
      const userCount = await this.userService.countAll();
      const chunks = formatAnnouncementChunks(entries);
      const restCount = chunks.length - 1;
      const restLabel = restCount === 1 ? 'чанк' : 'чанки';
      const preview =
        restCount > 0 ? `${chunks[0]}\n\n... (ще ${restCount} ${restLabel})` : chunks[0];

      await ctx.reply(
        `📢 Готовий анонс для розсилки\n\n` +
          `📦 Записів: ${entries.length}\n` +
          `📨 Чанків на юзера: ${chunks.length}\n` +
          `👥 Юзерів: ${userCount}\n\n` +
          `Превʼю першого чанку:\n──────────────\n${preview}\n──────────────`,
        {
          reply_markup: {
            inline_keyboard: [
              [{ text: '✅ Розіслати', callback_data: 'announce_confirm' }],
              [{ text: '❌ Скасувати', callback_data: 'announce_cancel' }],
            ],
          },
        },
      );
    });

    this.bot.on('text', async (ctx) => {
      const text = ctx.message.text.trim();

      // Кнопки напрямку ("🇩🇰 Датська", "🔁🇺🇦 Українська") залежать від словника, тому не через hears.
      // Як і інші кнопки меню, мають пріоритет над очікуванням вводу.
      const direction = this.parseDirectionButton(text);
      if (direction) {
        await this.handleDirectionButton(ctx, direction.flag, direction.review);
        return;
      }

      if (ctx.session?.awaitingFeedback) {
        await this.handleFeedbackText(ctx, text);
        return;
      }

      if (ctx.session?.awaitingDictRename) {
        await this.handleRenameText(ctx, ctx.session.awaitingDictRename, text);
        return;
      }

      if (ctx.session?.awaitingSheetUrl) {
        await this.handleSheetUrlText(ctx, ctx.session.awaitingSheetUrl, text);
        return;
      }

      await ctx.reply('Використовуйте кнопки меню для навігації 👇', this.mainMenu(ctx));
    });

    this.bot.on('callback_query', async (ctx) => {
      if (!('data' in ctx.callbackQuery)) return;
      const data = ctx.callbackQuery.data;

      if (data.startsWith('learned_')) {
        // format: learned_<wordId>_<mode>
        const rest = data.slice('learned_'.length);
        const lastSep = rest.lastIndexOf('_');
        const wordId = rest.slice(0, lastSep);
        const mode = rest.slice(lastSep + 1) as LearningMode;
        try {
          const dict = await this.wordsService.markLearned(wordId, mode);
          const dirLabel = directionLabel(dict, mode, '→');
          await ctx.editMessageReplyMarkup({
            inline_keyboard: [
              [{ text: `✅ Вивчено (${dirLabel})`, callback_data: 'noop' }],
            ],
          });
          await ctx.answerCbQuery(`✅ Позначено вивченим у напрямку ${dirLabel}`);
        } catch {
          await ctx.answerCbQuery('❌ Слово вже не існує');
        }
        return;
      }

      if (data.startsWith('remove_')) {
        const wordId = data.slice('remove_'.length);
        let dictionaryId: string | null = null;
        try {
          dictionaryId = await this.wordsService.unmarkLearned(wordId);
          await ctx.answerCbQuery('🗑️ Знято з вивчених');
        } catch {
          await ctx.answerCbQuery('❌ Слово вже не існує');
        }

        const userId = BigInt(ctx.from.id);
        const dict = dictionaryId
          ? await this.dictionaryService.get(userId, dictionaryId)
          : await this.dictionaryService.getActive(userId);
        if (!dict) return;
        const learned = await this.wordsService.getLearnedWords(dict.id);
        if (learned.length === 0) {
          await ctx.editMessageText('📋 Всі слова знято з вивчених!');
          return;
        }
        await ctx.editMessageReplyMarkup({
          inline_keyboard: this.buildLearnedRemoveKeyboard(learned, dict),
        });
        return;
      }

      // clear_all_learned_<dictionaryId>; без id — зі старих повідомлень (до словників) → активний словник
      if (data === 'clear_all_learned' || data.startsWith('clear_all_learned_')) {
        const userId = BigInt(ctx.from.id);
        const dictId = data.slice('clear_all_learned_'.length);
        const dict = dictId
          ? await this.dictionaryService.get(userId, dictId)
          : await this.dictionaryService.getActive(userId);
        if (!dict) {
          await ctx.answerCbQuery('❌ Словник не знайдено');
          return;
        }
        const count = await this.wordsService.clearAllLearned(dict.id);
        await ctx.editMessageText(`🗑️ Знято мітку "вивчено" з ${count} слів у «${dict.name}»`);
        await ctx.answerCbQuery('✅ Готово');
        return;
      }

      if (data === 'back_to_learned_menu') {
        await ctx.deleteMessage();
        const dict = await this.dictionaryService.getActive(BigInt(ctx.from.id));
        const learned = dict ? await this.wordsService.getLearnedWords(dict.id) : [];
        await ctx.reply(
          `📚 Керування вивченими словами\n\nУ словнику ${learned.length} вивчених слів`,
          learnedWordsKeyboard(),
        );
        return;
      }

      if (data.startsWith('dict_')) {
        await this.handleDictionaryCallback(ctx, data);
        return;
      }

      if (data.startsWith('chlog_')) {
        const offset = Number.parseInt(data.slice('chlog_'.length), 10) || 0;
        const page = getChangelogPage(offset);
        try {
          await ctx.editMessageText(page.text, {
            reply_markup: { inline_keyboard: this.buildChangelogNav(page) },
          });
        } catch {
          /* same content — ігноруємо */
        }
        await ctx.answerCbQuery();
        return;
      }

      if (data.startsWith('announce_')) {
        if (!this.isAdmin(BigInt(ctx.from.id))) {
          await ctx.answerCbQuery('❌ Тільки для адмінів');
          return;
        }
        if (data === 'announce_cancel') {
          await ctx.editMessageText('❌ Розсилку скасовано.');
          await ctx.answerCbQuery();
          return;
        }
        if (data === 'announce_confirm') {
          await ctx.answerCbQuery('⏳ Починаю розсилку...');
          await this.handleBroadcast(ctx);
        }
        return;
      }

      if (data.startsWith('reviewed_')) {
        // format: reviewed_<wordId>_<mode>
        const rest = data.slice('reviewed_'.length);
        const lastSep = rest.lastIndexOf('_');
        const wordId = rest.slice(0, lastSep);
        const mode = rest.slice(lastSep + 1) as LearningMode;
        try {
          await this.wordsService.markReviewed(wordId, mode);
          await ctx.editMessageReplyMarkup({
            inline_keyboard: [[{ text: '✅ Повторив +1', callback_data: 'noop' }]],
          });
          await ctx.answerCbQuery('✅ +1 до лічильника повторень');
        } catch {
          await ctx.answerCbQuery('❌ Слово вже не існує');
        }
        return;
      }

      if (data === 'noop') {
        await ctx.answerCbQuery();
      }
    });

    this.bot.catch((err, ctx) => {
      this.logger.error(`Bot error for ${ctx.updateType}:`, err);
      ctx.reply('Виникла помилка. Спробуйте ще раз.');
    });
  }

  // ─────────────────────────── Навчання / повторення ───────────────────────────

  /** Активний словник або повідомлення "додай словник" (тоді повертає null). */
  private async requireActiveDictionary(ctx: BotContext): Promise<Dictionary | null> {
    const dict = await this.dictionaryService.getActive(BigInt(ctx.from.id));
    if (!dict) {
      await ctx.reply(
        '📂 У тебе ще немає жодного словника.\n\n' +
          'Словник = Google Sheets таблиця + мова, яку вчиш. Додай перший 👇',
        { reply_markup: { inline_keyboard: [[{ text: '➕ Додати словник', callback_data: 'dict_add' }]] } },
      );
      return null;
    }
    return dict;
  }

  /** «Датська» 🇩🇰→🇺🇦 */
  private dictTitle(dict: Dictionary): string {
    return `«${dict.name}» ${directionLabel(dict, 'en', '→')}`;
  }

  private async sendLearningMenu(ctx: BotContext, dict: Dictionary) {
    const stats = await this.wordsService.getStats(dict.id);
    if (stats.total === 0) {
      await ctx.reply(
        `❌ У словнику ${this.dictTitle(dict)} ще немає слів.\n\n` +
          `Натисни «🔄 Синхронізувати», щоб завантажити їх з таблиці.`,
        this.mainMenu(ctx),
      );
      return;
    }
    const l = getLanguage(dict.learnLang).flag;
    const n = getLanguage(dict.nativeLang).flag;
    await ctx.reply(
      `📖 Навчання · ${this.dictTitle(dict)}\n\n` +
        `📊 Слів: ${stats.total}\n` +
        `✅ Вивчено ${l}→${n}: ${stats.learnedEn} | ${n}→${l}: ${stats.learnedUk}\n` +
        `🔁 Цикл ${l}: ${stats.passedInCurrentEnCycle} / ${stats.notLearnedEn}\n` +
        `🔁 Цикл ${n}: ${stats.passedInCurrentUkCycle} / ${stats.notLearnedUk}\n\n` +
        `💡 Натисніть на заблюрений текст, щоб його розкрити!`,
      learningMenuKeyboard(dict),
    );
  }

  private async sendReviewMenu(ctx: BotContext, dict: Dictionary) {
    const stats = await this.wordsService.getReviewStats(dict.id);
    if (stats.learnedEn === 0 && stats.learnedUk === 0) {
      await ctx.reply(
        `❌ У словнику ${this.dictTitle(dict)} ще немає вивчених слів. Спочатку повчи їх у меню навчання.`,
        this.mainMenu(ctx),
      );
      return;
    }
    await ctx.reply(
      `🔁 Повторення · ${this.dictTitle(dict)}\n\n` +
        `${directionLabel(dict, 'en', '→')} вивчених: ${stats.learnedEn} (залишилось у колі: ${stats.remainingEn})\n` +
        `${directionLabel(dict, 'uk', '→')} вивчених: ${stats.learnedUk} (залишилось у колі: ${stats.remainingUk})\n\n` +
        `💡 Слова випадають випадково. Коли пройдеш усі — коло почнеться заново.`,
      reviewMenuKeyboard(dict),
    );
  }

  /**
   * Розпізнає кнопку напрямку: "[🔁]<прапорець> <назва мови>" або стару "🇺🇸 Англійське".
   * Повертає прапорець натиснутої мови — який це напрямок, вирішує активний словник.
   */
  private parseDirectionButton(text: string): { flag: string; review: boolean } | null {
    const review = text.startsWith(REVIEW_PREFIX);
    const body = review ? text.slice(REVIEW_PREFIX.length) : text;
    const sep = body.indexOf(' ');
    if (sep <= 0) return null;
    const lang = getLanguageByFlag(body.slice(0, sep));
    if (!lang) return null;
    const label = body.slice(sep + 1);
    if (label !== lang.name && !LEGACY_DIRECTION_LABELS.includes(label)) return null;
    return { flag: lang.flag, review };
  }

  private async handleDirectionButton(ctx: BotContext, flag: string, review: boolean) {
    const dict = await this.requireActiveDictionary(ctx);
    if (!dict) return;

    let mode: LearningMode | null = null;
    if (flag === getLanguage(dict.learnLang).flag) mode = 'en';
    else if (flag === getLanguage(dict.nativeLang).flag) mode = 'uk';

    if (!mode) {
      // Кнопка від іншого словника (клавіатура не оновилась після перемикання) — показуємо актуальне меню.
      if (review) await this.sendReviewMenu(ctx, dict);
      else await this.sendLearningMenu(ctx, dict);
      return;
    }

    if (review) await this.handleReviewWord(ctx, dict, mode);
    else await this.handleGetWord(ctx, dict, mode);
  }

  private async handleReviewWord(ctx: BotContext, dict: Dictionary, mode: LearningMode) {
    try {
      const { word, cycleReset, done, total } = await this.wordsService.getReviewWord(dict, mode);

      const header = cycleReset
        ? '🎉 Ти повторив усі слова у цьому напрямку\\! Починаємо нове коло\\.\n\n'
        : '';

      await ctx.reply(
        header + this.buildCardText(word, dict, mode) + `\n\n📊 ${done}/${total}`,
        {
          parse_mode: 'MarkdownV2',
          reply_markup: {
            inline_keyboard: [
              [{ text: '✅ Повторив', callback_data: `reviewed_${word.id}_${mode}` }],
            ],
          },
        },
      );
    } catch (error) {
      await ctx.reply(`❌ ${error.message}`, reviewMenuKeyboard(dict));
    }
  }

  private async handleGetWord(ctx: BotContext, dict: Dictionary, mode: LearningMode) {
    try {
      const { word, cycleReset, done, total } = await this.wordsService.getRandomWord(dict, mode);

      const header = cycleReset
        ? '🎉 Ти пройшов усі слова у цьому напрямку\\! Пул скинуто, починаємо нове коло\\.\n\n'
        : '';

      await ctx.reply(
        header + this.buildCardText(word, dict, mode) + `\n\n📊 ${done}/${total}`,
        {
          parse_mode: 'MarkdownV2',
          reply_markup: {
            inline_keyboard: [
              [{ text: '✅ Вивчено', callback_data: `learned_${word.id}_${mode}` }],
            ],
          },
        },
      );
    } catch (error) {
      await ctx.reply(`❌ ${error.message}`, learningMenuKeyboard(dict));
    }
  }

  /**
   * Текст картки слова (вже екранований під MarkdownV2), без заголовка і лічильника.
   * Транскрипція (колонка C) — окремим рядком одразу під словом мовою, яку вчать,
   * щоб довгі слова/фрази не переносились посеред рядка:
   *  - 'en': слово жирним, під ним транскрипція курсивом, нижче переклад у спойлері
   *  - 'uk': переклад жирним, нижче слово і транскрипція — кожне у своєму спойлері
   */
  private buildCardText(word: Word, dict: Dictionary, mode: LearningMode): string {
    const learnFlag = getLanguage(dict.learnLang).flag;
    const nativeFlag = getLanguage(dict.nativeLang).flag;
    const foreign = this.escapeMarkdownV2(word.english);
    const native = this.escapeMarkdownV2(word.translation);
    const ipa = this.formatTranscription(word.transcription);
    const ipaEsc = ipa ? this.escapeMarkdownV2(ipa) : null;

    if (mode === 'en') {
      const ipaLine = ipaEsc ? `🔈 _${ipaEsc}_\n` : '';
      return `${learnFlag} *${foreign}*\n${ipaLine}\n${nativeFlag} ||${native}||`;
    }

    const ipaLine = ipaEsc ? `\n🔈 ||_${ipaEsc}_||` : '';
    return `${nativeFlag} *${native}*\n\n${learnFlag} ||${foreign}||${ipaLine}`;
  }

  /**
   * Нормалізує транскрипцію до вигляду [kəmˈpleɪn]: прибирає зайві дужки/слеші,
   * які юзер міг сам написати в таблиці. Порожнє значення → null.
   */
  private formatTranscription(raw: string | null | undefined): string | null {
    const inner = (raw ?? '')
      .trim()
      .replace(/^[\[\/(|]+/, '')
      .replace(/[\]\/)|]+$/, '')
      .trim();
    return inner ? `[${inner}]` : null;
  }

  private buildLearnedRemoveKeyboard(words: Word[], dict: Dictionary): InlineKeyboard {
    const keyboard: InlineKeyboard = [];
    for (let i = 0; i < words.length; i += 2) {
      const row = [
        { text: `❌ ${this.learnedLabel(words[i], dict)}`, callback_data: `remove_${words[i].id}` },
      ];
      if (words[i + 1]) {
        row.push({
          text: `❌ ${this.learnedLabel(words[i + 1], dict)}`,
          callback_data: `remove_${words[i + 1].id}`,
        });
      }
      keyboard.push(row);
    }
    keyboard.push([{ text: '🗑️ Очистити все', callback_data: `clear_all_learned_${dict.id}` }]);
    keyboard.push([{ text: '⬅️ Назад', callback_data: 'back_to_learned_menu' }]);
    return keyboard;
  }

  private learnedLabel(w: Word, dict: Dictionary): string {
    const l = getLanguage(dict.learnLang).flag;
    const n = getLanguage(dict.nativeLang).flag;
    let flags = '';
    if (w.learnedEn && w.learnedUk) flags = `${l}${n}`;
    else if (w.learnedEn) flags = l;
    else flags = n;
    return `${flags} ${w.english}`;
  }

  private formatSyncResult(r: SyncResult, dict: Dictionary): string {
    return (
      `✅ Синхронізація завершена\n\n` +
      `➕ Додано: ${r.added}\n` +
      `📝 Оновлено: ${r.updated}\n` +
      `➖ Видалено: ${r.removed}\n` +
      `📊 Всього в словнику «${dict.name}»: ${r.total}` +
      this.formatDuplicates(r.duplicates)
    );
  }

  private formatDuplicates(words: string[]): string {
    if (!words.length) return '';

    const lines = words.slice(0, MAX_SHOWN_DUPLICATES).map((word) => {
      // Ріжемо за кодовими точками, щоб не розірвати емодзі навпіл.
      const chars = Array.from(word);
      return chars.length > MAX_DUPLICATE_WORD_LENGTH
        ? `• ${chars.slice(0, MAX_DUPLICATE_WORD_LENGTH).join('')}…`
        : `• ${word}`;
    });
    if (words.length > MAX_SHOWN_DUPLICATES) {
      lines.push(`і ще ${words.length - MAX_SHOWN_DUPLICATES}`);
    }

    return `\n\n⚠️ Повторюються в таблиці:\n${lines.join('\n')}`;
  }

  /** Синк зі статус-повідомленням, яке редагується в результат. true — успіх. */
  private async syncWithStatus(
    ctx: BotContext,
    dict: Dictionary,
    statusText: string,
    successPrefix = '',
  ): Promise<boolean> {
    const status = await ctx.reply(statusText);
    try {
      const result = await this.syncService.syncWords(dict.id);
      await ctx.telegram.editMessageText(
        ctx.chat.id,
        status.message_id,
        undefined,
        successPrefix + this.formatSyncResult(result, dict),
      );
      return true;
    } catch (error) {
      this.logger.error('Sync error:', error);
      await ctx.telegram.editMessageText(
        ctx.chat.id,
        status.message_id,
        undefined,
        `❌ Помилка синхронізації:\n${error.message}\n\n` +
          `Переконайся, що таблиця доступна за посиланням і слова стоять у колонці B.`,
      );
      return false;
    }
  }

  // ─────────────────────────────── Словники ───────────────────────────────

  private async buildDictionaryList(userId: bigint, notice?: string): Promise<View> {
    const dicts = await this.dictionaryService.list(userId);
    const activeId = await this.dictionaryService.getActiveId(userId);
    const head = (notice ? `${notice}\n\n` : '') + `📂 Мої словники\n\n`;

    if (dicts.length === 0) {
      return {
        text:
          head +
          'Поки що порожньо.\n\nСловник = Google Sheets таблиця + мова, яку вчиш, і мова перекладу. Додай перший 👇',
        keyboard: [[{ text: '➕ Додати словник', callback_data: 'dict_add' }]],
      };
    }

    const lines = dicts.map(
      (d) =>
        `${d.id === activeId ? '✅' : '▫️'} ${d.name} · ${directionLabel(d, 'en', '→')} · ${this.pluralWords(d.wordCount)}`,
    );
    const keyboard: InlineKeyboard = dicts.map((d: DictionaryWithCount) => [
      {
        text: `${d.id === activeId ? '✅ ' : ''}${getLanguage(d.learnLang).flag} ${d.name}`,
        callback_data: `dict_open_${d.id}`,
      },
    ]);
    if (dicts.length < MAX_DICTIONARIES) {
      keyboard.push([{ text: '➕ Додати словник', callback_data: 'dict_add' }]);
    }

    return {
      text:
        head +
        lines.join('\n') +
        `\n\n✅ — активний: з ним працюють навчання, повторення і синхронізація.\n` +
        `Натисни на словник, щоб зробити його активним, перейменувати чи змінити.`,
      keyboard,
    };
  }

  private async buildDictionaryDetail(userId: bigint, dict: Dictionary, notice?: string): Promise<View> {
    const [count, activeId] = await Promise.all([
      this.dictionaryService.countWords(dict.id),
      this.dictionaryService.getActiveId(userId),
    ]);
    const isActive = activeId === dict.id;
    const learn = getLanguage(dict.learnLang);
    const native = getLanguage(dict.nativeLang);

    const keyboard: InlineKeyboard = [];
    if (!isActive) {
      keyboard.push([{ text: '✅ Зробити активним', callback_data: `dict_use_${dict.id}` }]);
    }
    keyboard.push(
      [
        { text: '✏️ Назва', callback_data: `dict_ren_${dict.id}` },
        { text: '🌐 Мови', callback_data: `dict_lang_${dict.id}` },
      ],
      [
        { text: '🔗 Таблиця', callback_data: `dict_url_${dict.id}` },
        { text: '🗑️ Видалити', callback_data: `dict_del_${dict.id}` },
      ],
      [{ text: '⬅️ До списку', callback_data: 'dict_list' }],
    );

    return {
      text:
        (notice ? `${notice}\n\n` : '') +
        `📂 ${dict.name}${isActive ? ' (активний)' : ''}\n\n` +
        `🌐 ${learn.flag} ${learn.name} → ${native.flag} ${native.name}\n` +
        `📊 Слів: ${count}\n` +
        `🕒 Синхронізовано: ${dict.lastSyncAt ? this.formatDate(dict.lastSyncAt) : 'ще ні'}\n` +
        `🔗 ${dict.sheetUrl || '—'}`,
      keyboard,
    };
  }

  /**
   * Вибір мови. step 'learn' — мова слів (колонка B), 'native' — мова перекладу (колонка D).
   * dictionaryId задано — міняємо мови існуючого словника, інакше — створюємо новий.
   */
  private buildLanguagePicker(step: 'learn' | 'native', learnCode?: string, dictionaryId?: string): View {
    const keyboard: InlineKeyboard = [];
    let langs = [...LANGUAGES];
    let text: string;
    let back: string;

    if (step === 'learn') {
      text = '🌐 Яку мову вчиш?\n\nЦе мова слів у колонці B твоєї таблиці.';
      back = dictionaryId ? `dict_open_${dictionaryId}` : 'dict_list';
    } else {
      const learn = getLanguage(learnCode!);
      // Мова перекладу: українська першою, мову слів прибираємо.
      langs = langs
        .filter((l) => l.code !== learnCode)
        .sort((a, b) => Number(b.code === 'uk') - Number(a.code === 'uk'));
      text = `🌐 ${learn.flag} ${learn.name} → ?\n\nНа яку мову перекладаєш? Це мова колонки D.`;
      back = dictionaryId ? `dict_lang_${dictionaryId}` : 'dict_add';
    }

    const cb = (code: string) => {
      if (step === 'learn') return dictionaryId ? `dict_ll_${dictionaryId}_${code}` : `dict_nl_${code}`;
      return dictionaryId
        ? `dict_ln_${dictionaryId}_${learnCode}_${code}`
        : `dict_nn_${learnCode}_${code}`;
    };

    // 2 в ряд — щоб довгі назви ("🇵🇹 Португальська") не обрізались на вузьких екранах.
    for (let i = 0; i < langs.length; i += 2) {
      keyboard.push(
        langs.slice(i, i + 2).map((l) => ({ text: `${l.flag} ${l.name}`, callback_data: cb(l.code) })),
      );
    }
    keyboard.push([{ text: '⬅️ Назад', callback_data: back }]);
    return { text, keyboard };
  }

  private sheetInstructions(header: string): string {
    return (
      `${header}\n\n` +
      `📋 Надішли посилання на Google Sheets таблицю.\n\n` +
      `Таблиця має бути доступна за посиланням (перегляд), колонки:\n` +
      `• B — слово мовою, яку вчиш\n` +
      `• C — транскрипція (необов'язково)\n` +
      `• D — переклад\n` +
      `• F — маркер «вивчено» (будь-який текст = рядок ігнорується)`
    );
  }

  private async handleDictionaryCallback(ctx: BotContext, data: string) {
    const userId = BigInt(ctx.from.id);
    const show = async (view: View) => {
      try {
        await ctx.editMessageText(view.text, {
          reply_markup: { inline_keyboard: view.keyboard },
          ...NO_PREVIEW,
        });
      } catch {
        /* message is not modified — ігноруємо */
      }
    };
    const cancelKb: InlineKeyboard = [[{ text: '❌ Скасувати', callback_data: 'dict_cancel' }]];
    let m: RegExpMatchArray | null;

    if (data === 'dict_list' || data === 'dict_cancel') {
      if (data === 'dict_cancel') ctx.session = {};
      await show(await this.buildDictionaryList(userId));
      await ctx.answerCbQuery();
      return;
    }

    // ── Новий словник: мова слів → мова перекладу → посилання
    if (data === 'dict_add') {
      const count = (await this.dictionaryService.list(userId)).length;
      if (count >= MAX_DICTIONARIES) {
        await ctx.answerCbQuery(`Максимум ${MAX_DICTIONARIES} словників`, { show_alert: true });
        return;
      }
      await show(this.buildLanguagePicker('learn'));
      await ctx.answerCbQuery();
      return;
    }
    if ((m = data.match(/^dict_nl_([a-z]{2})$/))) {
      await show(this.buildLanguagePicker('native', m[1]));
      await ctx.answerCbQuery();
      return;
    }
    if ((m = data.match(/^dict_nn_([a-z]{2})_([a-z]{2})$/))) {
      const learn = getLanguage(m[1]);
      const native = getLanguage(m[2]);
      ctx.session = { awaitingSheetUrl: { learnLang: learn.code, nativeLang: native.code } };
      await show({
        text: this.sheetInstructions(
          `🆕 Новий словник: ${learn.flag} ${learn.name} → ${native.flag} ${native.name}`,
        ),
        keyboard: cancelKb,
      });
      await ctx.answerCbQuery();
      return;
    }

    // ── Зміна мов існуючого словника (id може містити "_", тому коди мов парсимо з кінця)
    if ((m = data.match(/^dict_ll_(.+)_([a-z]{2})$/))) {
      const dict = await this.dictionaryService.get(userId, m[1]);
      if (!dict) return this.dictNotFound(ctx, show);
      await show(this.buildLanguagePicker('native', m[2], dict.id));
      await ctx.answerCbQuery();
      return;
    }
    if ((m = data.match(/^dict_ln_(.+)_([a-z]{2})_([a-z]{2})$/))) {
      const dict = await this.dictionaryService.get(userId, m[1]);
      if (!dict) return this.dictNotFound(ctx, show);
      await this.dictionaryService.setLanguages(userId, dict.id, m[2], m[3]);
      const updated = await this.dictionaryService.get(userId, dict.id);
      await show(await this.buildDictionaryDetail(userId, updated!, '✅ Мови змінено'));
      await ctx.answerCbQuery('✅ Мови змінено');
      return;
    }

    // ── Дії над існуючим словником: dict_<action>_<id>
    m = data.match(/^dict_(open|use|ren|url|lang|del|delok)_(.+)$/);
    if (!m) {
      await ctx.answerCbQuery();
      return;
    }
    const [, action, id] = m;
    const dict = await this.dictionaryService.get(userId, id);
    if (!dict) return this.dictNotFound(ctx, show);

    switch (action) {
      case 'open':
        await show(await this.buildDictionaryDetail(userId, dict));
        await ctx.answerCbQuery();
        return;

      case 'use':
        await this.dictionaryService.setActive(userId, dict.id);
        await show(await this.buildDictionaryDetail(userId, dict));
        await ctx.answerCbQuery(`✅ Активний: ${dict.name}`);
        // Нове меню навчання — щоб кнопки напрямку оновились під мови цього словника.
        await this.sendLearningMenu(ctx, dict);
        return;

      case 'ren':
        ctx.session = { awaitingDictRename: dict.id };
        await ctx.answerCbQuery();
        await ctx.reply(
          `✏️ Надішли нову назву для «${dict.name}» (до ${DICTIONARY_NAME_MAX} символів).`,
          { reply_markup: { inline_keyboard: cancelKb } },
        );
        return;

      case 'url':
        ctx.session = { awaitingSheetUrl: { dictionaryId: dict.id } };
        await ctx.answerCbQuery();
        await ctx.reply(
          this.sheetInstructions(
            `🔗 Зміна таблиці для «${dict.name}»\n\nЗараз: ${dict.sheetUrl || '—'}\n\n` +
              `⚠️ Слова, яких немає в новій таблиці, буде видалено разом з прогресом.`,
          ),
          { reply_markup: { inline_keyboard: cancelKb }, ...NO_PREVIEW },
        );
        return;

      case 'lang':
        await show(this.buildLanguagePicker('learn', undefined, dict.id));
        await ctx.answerCbQuery();
        return;

      case 'del': {
        const count = await this.dictionaryService.countWords(dict.id);
        await show({
          text:
            `🗑️ Видалити словник «${dict.name}»?\n\n` +
            `Буде видалено ${this.pluralWords(count)} разом з прогресом. Саму Google-таблицю це не зачепить.`,
          keyboard: [
            [{ text: '🗑️ Так, видалити', callback_data: `dict_delok_${dict.id}` }],
            [{ text: '⬅️ Скасувати', callback_data: `dict_open_${dict.id}` }],
          ],
        });
        await ctx.answerCbQuery();
        return;
      }

      case 'delok':
        await this.dictionaryService.delete(userId, dict.id);
        ctx.session = {};
        await show(await this.buildDictionaryList(userId, `🗑️ Словник «${dict.name}» видалено`));
        await ctx.answerCbQuery('🗑️ Видалено');
        return;
    }
  }

  private async dictNotFound(ctx: BotContext, show: (v: View) => Promise<void>) {
    await ctx.answerCbQuery('❌ Словник не знайдено');
    await show(await this.buildDictionaryList(BigInt(ctx.from.id)));
  }

  private async handleRenameText(ctx: BotContext, dictionaryId: string, text: string) {
    if (!text) {
      await ctx.reply('❌ Назва не може бути порожньою. Надішли ще раз.');
      return;
    }
    if (text.length > DICTIONARY_NAME_MAX) {
      await ctx.reply(`❌ Задовга назва (максимум ${DICTIONARY_NAME_MAX} символів). Надішли коротшу.`);
      return;
    }
    const userId = BigInt(ctx.from.id);
    const dict = await this.dictionaryService.rename(userId, dictionaryId, text);
    ctx.session = {};
    if (!dict) {
      await ctx.reply('❌ Словник не знайдено.', this.mainMenu(ctx));
      return;
    }
    const view = await this.buildDictionaryDetail(userId, dict, '✅ Назву змінено');
    await ctx.reply(view.text, { reply_markup: { inline_keyboard: view.keyboard }, ...NO_PREVIEW });
  }

  private async handleSheetUrlText(
    ctx: BotContext,
    pending: NonNullable<NonNullable<BotContext['session']>['awaitingSheetUrl']>,
    url: string,
  ) {
    if (!this.googleSheetsService.isValidGoogleSheetsUrl(url)) {
      await ctx.reply(
        '❌ Невірний формат посилання. Надішли посилання на Google Sheets ' +
          '(https://docs.google.com/spreadsheets/d/...).',
      );
      return;
    }
    const userId = BigInt(ctx.from.id);

    // Зміна таблиці існуючого словника: при помилці синку повертаємо старе посилання.
    if (pending.dictionaryId) {
      const dict = await this.dictionaryService.get(userId, pending.dictionaryId);
      if (!dict) {
        ctx.session = {};
        await ctx.reply('❌ Словник не знайдено.', this.mainMenu(ctx));
        return;
      }
      await this.dictionaryService.setSheetUrl(userId, dict.id, url);
      const ok = await this.syncWithStatus(
        ctx,
        dict,
        '🔄 Завантажую слова з нової таблиці...',
        `✅ Таблицю для «${dict.name}» оновлено!\n\n`,
      );
      if (!ok) {
        await this.dictionaryService.setSheetUrl(userId, dict.id, dict.sheetUrl);
        await ctx.reply('↩️ Посилання не змінено. Перевір таблицю і надішли посилання ще раз.');
        return;
      }
      ctx.session = {};
      return;
    }

    // Новий словник: створюємо, синкаємо; якщо таблиця не читається — відкочуємо.
    const { learnLang, nativeLang } = pending;
    if (!learnLang || !nativeLang) {
      ctx.session = {};
      await ctx.reply('❌ Щось пішло не так. Почни заново в «📂 Мої словники».', this.mainMenu(ctx));
      return;
    }

    const u = ctx.from;
    await this.userService.upsertUser({
      telegramId: userId,
      firstName: u.first_name,
      lastName: u.last_name,
      username: u.username,
    });
    const prevActive = await this.dictionaryService.getActiveId(userId);
    const dict = await this.dictionaryService.create(userId, { learnLang, nativeLang, sheetUrl: url });

    const ok = await this.syncWithStatus(
      ctx,
      dict,
      '🔄 Завантажую слова з таблиці...',
      `✅ Словник «${dict.name}» створено і зроблено активним!\n` +
        `Назву можна змінити в «${DICTIONARIES_BUTTON}».\n\n`,
    );
    if (!ok) {
      await this.dictionaryService.delete(userId, dict.id);
      await this.dictionaryService.setActive(userId, prevActive);
      await ctx.reply('Словник не створено. Перевір таблицю і надішли посилання ще раз.');
      return;
    }
    ctx.session = {};
    await this.sendLearningMenu(ctx, dict);
  }

  private pluralWords(n: number): string {
    const mod10 = n % 10;
    const mod100 = n % 100;
    if (mod10 === 1 && mod100 !== 11) return `${n} слово`;
    if (mod10 >= 2 && mod10 <= 4 && (mod100 < 12 || mod100 > 14)) return `${n} слова`;
    return `${n} слів`;
  }

  private formatDate(d: Date): string {
    const p = (x: number) => String(x).padStart(2, '0');
    return `${p(d.getDate())}.${p(d.getMonth() + 1)} ${p(d.getHours())}:${p(d.getMinutes())}`;
  }

  private async handleFeedbackText(ctx: BotContext, text: string) {
    const userId = BigInt(ctx.from.id);

    if (!text) {
      await ctx.reply('❌ Порожнє повідомлення. Спробуйте ще раз.');
      return;
    }

    try {
      await this.feedbackService.create(userId, text);

      await ctx.reply(
        '✅ Дякую! Повідомлення надіслано розробнику.',
        this.mainMenu(ctx),
      );

      // Пересилаємо адмінам
      const u = ctx.from;
      const name = u.first_name + (u.last_name ? ` ${u.last_name}` : '');
      const handle = u.username ? `@${u.username}` : '—';
      const adminMsg =
        `📨 Нове повідомлення\n\n` +
        `👤 ${name} (${handle})\n` +
        `🆔 ${u.id}\n\n` +
        `──────────────\n${text}\n──────────────`;

      for (const adminId of this.adminIds) {
        try {
          await this.bot.telegram.sendMessage(adminId, adminMsg);
        } catch (err) {
          this.logger.error(`Не вдалось переслати feedback адміну ${adminId}:`, err);
        }
      }
    } catch (err) {
      if (err instanceof FeedbackRateLimitError) {
        await ctx.reply(
          `⏳ Зачекайте ще ${err.waitMinutes} хв перед наступним повідомленням.`,
          this.mainMenu(ctx),
        );
      } else {
        this.logger.error('Feedback save error:', err);
        await ctx.reply('❌ Не вдалося зберегти. Спробуйте пізніше.', this.mainMenu(ctx));
      }
    }

    ctx.session = {};
  }

  private buildChangelogNav(page: { offset: number; pageSize: number; hasPrev: boolean; hasMore: boolean }) {
    const row: { text: string; callback_data: string }[] = [];
    if (page.hasPrev) {
      row.push({
        text: '⬅️ Новіші',
        callback_data: `chlog_${Math.max(0, page.offset - page.pageSize)}`,
      });
    }
    if (page.hasMore) {
      row.push({
        text: '📜 Старіші',
        callback_data: `chlog_${page.offset + page.pageSize}`,
      });
    }
    return row.length > 0 ? [row] : [];
  }

  private async handleBroadcast(ctx: BotContext) {
    const entries = await this.announcementService.findAllPending();
    if (entries.length === 0) {
      await ctx.editMessageText('❌ Немає анонсів для розсилки (можливо вже розіслано).');
      return;
    }

    await ctx.editMessageText(`⏳ Розсилаю ${entries.length} записів...`);

    try {
      const result = await this.announcementService.broadcast(
        entries,
        this.bot,
        BigInt(ctx.from.id),
      );
      await ctx.reply(
        `✅ Розсилку завершено\n\n` +
          `📦 Записів: ${entries.length}\n` +
          `📨 Чанків на юзера: ${result.chunks}\n` +
          `📤 Доставлено: ${result.recipients}\n` +
          `❌ Помилок: ${result.failures}`,
        this.mainMenu(ctx),
      );
    } catch (err) {
      this.logger.error('Broadcast error:', err);
      await ctx.reply(`❌ Помилка: ${(err as Error).message}`, this.mainMenu(ctx));
    }
  }

  private async formatFeedbackList(): Promise<string> {
    const items = await this.feedbackService.listRecent(20);
    if (items.length === 0) return '📥 Поки що немає повідомлень.';

    const lines = items.map((f, i) => {
      const date = this.formatDate(f.createdAt);
      const u = f.user;
      const name = u.firstName || 'без імені';
      const handle = u.username ? `@${u.username}` : `id:${u.telegramId}`;
      const truncated = f.text.length > 300 ? f.text.slice(0, 300) + '…' : f.text;
      return `${i + 1}. ${date} — ${name} (${handle})\n${truncated}`;
    });

    return `📥 Останні ${items.length} повідомлень:\n\n${lines.join('\n\n')}`;
  }
}
