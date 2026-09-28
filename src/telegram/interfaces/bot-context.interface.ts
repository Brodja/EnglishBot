import { Context } from 'telegraf';

export interface BotContext extends Context {
  session?: {
    /**
     * Чекаємо посилання на таблицю:
     *  - з dictionaryId — міняємо таблицю існуючого словника
     *  - з learnLang/nativeLang — створюємо новий словник
     */
    awaitingSheetUrl?: { dictionaryId?: string; learnLang?: string; nativeLang?: string };
    /** Чекаємо нову назву для словника з цим id. */
    awaitingDictRename?: string;
    awaitingFeedback?: boolean;
    currentMenu?: 'main' | 'learning';
  };
}
