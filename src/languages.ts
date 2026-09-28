export interface Language {
  /** Короткий код, зберігається в БД (Dictionary.learnLang / nativeLang). */
  code: string;
  flag: string;
  /** Назва українською — використовується в кнопках і підписах. */
  name: string;
}

/**
 * Пул мов для словників. Прапорці мають бути унікальні: по прапорцю бот
 * розпізнає, яку кнопку напрямку натиснули.
 * Щоб додати мову — просто допиши рядок (код — 2 малі латинські літери).
 */
export const LANGUAGES: readonly Language[] = [
  { code: 'en', flag: '🇺🇸', name: 'Англійська' },
  { code: 'uk', flag: '🇺🇦', name: 'Українська' },
  { code: 'da', flag: '🇩🇰', name: 'Датська' },
  { code: 'de', flag: '🇩🇪', name: 'Німецька' },
  { code: 'fr', flag: '🇫🇷', name: 'Французька' },
  { code: 'es', flag: '🇪🇸', name: 'Іспанська' },
  { code: 'it', flag: '🇮🇹', name: 'Італійська' },
  { code: 'pl', flag: '🇵🇱', name: 'Польська' },
  { code: 'pt', flag: '🇵🇹', name: 'Португальська' },
  { code: 'nl', flag: '🇳🇱', name: 'Нідерландська' },
  { code: 'sv', flag: '🇸🇪', name: 'Шведська' },
  { code: 'no', flag: '🇳🇴', name: 'Норвезька' },
  { code: 'cs', flag: '🇨🇿', name: 'Чеська' },
  { code: 'tr', flag: '🇹🇷', name: 'Турецька' },
  { code: 'ja', flag: '🇯🇵', name: 'Японська' },
  { code: 'ko', flag: '🇰🇷', name: 'Корейська' },
  { code: 'zh', flag: '🇨🇳', name: 'Китайська' },
];

const BY_CODE = new Map(LANGUAGES.map((l) => [l.code, l]));

export function isLanguageCode(code: string): boolean {
  return BY_CODE.has(code);
}

/** Мова за кодом. Невідомий код (напр. мову прибрали з пулу) → нейтральний прапорець. */
export function getLanguage(code: string): Language {
  return BY_CODE.get(code) ?? { code, flag: '🏳️', name: code };
}

/** Мова за прапорцем (для розпізнавання натиснутої кнопки напрямку). */
export function getLanguageByFlag(flag: string): Language | undefined {
  return LANGUAGES.find((l) => l.flag === flag);
}
