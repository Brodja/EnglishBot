import { Markup } from 'telegraf';
import { Dictionary } from '@prisma/client';
import { getLanguage } from '../../languages';

export const DICTIONARIES_BUTTON = '📂 Мої словники';
export const REVIEW_PREFIX = '🔁';

export const mainMenuKeyboard = (isAdmin = false) => {
  const rows: string[][] = [
    ['📚 Навчання', '🔁 Повторення'],
    ['🔄 Синхронізувати', DICTIONARIES_BUTTON],
    ['ℹ️ Допомога', '📝 Оновлення'],
    ['📬 Зворотний зв\'язок'],
  ];
  if (isAdmin) rows.push(['📥 Повідомлення', '📢 Анонсувати']);
  return Markup.keyboard(rows).resize().persistent();
};

/**
 * Кнопки напрямку для словника: "🇩🇰 Датська" (показати слово) і "🇺🇦 Українська" (показати переклад).
 * Текст кнопки розпізнається по прапорцю — див. TelegramService.parseDirectionButton.
 */
export const directionButtons = (dict: Dictionary, prefix = ''): [string, string] => {
  const learn = getLanguage(dict.learnLang);
  const native = getLanguage(dict.nativeLang);
  return [`${prefix}${learn.flag} ${learn.name}`, `${prefix}${native.flag} ${native.name}`];
};

export const learningMenuKeyboard = (dict: Dictionary) =>
  Markup.keyboard([
    directionButtons(dict),
    ['📚 Вивчені', '🔄 Синхронізувати'],
    [DICTIONARIES_BUTTON, '⬅️ Назад'],
  ])
    .resize()
    .persistent();

export const reviewMenuKeyboard = (dict: Dictionary) =>
  Markup.keyboard([directionButtons(dict, REVIEW_PREFIX), [DICTIONARIES_BUTTON, '⬅️ Назад']])
    .resize()
    .persistent();

export const learnedWordsKeyboard = () =>
  Markup.keyboard([
    ['📋 Усі вивчені', '🗑️ Видалити'],
    ['⬅️ До навчання'],
  ])
    .resize()
    .persistent();
