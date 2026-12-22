// Covers:
// - AC-1, U-1, EC-3, EC-5: duplicate list at all three sync places, plain text, no parse_mode, shown again on re-sync
// - AC-2: heading, blank line, each word once, lower case, order of first appearance
// - AC-3, EC-2: at most 10 words, then "і ще N"
// - AC-4, EC-1, EC-4, EC-6: without duplicates the message is the same as before the change
// - AC-5: translation and transcription of the last row are stored, the word counts once
// - AC-6, U-1, EC-7: words are cut at 50 characters, the message fits into 4096
// - AC-7: a sheet read or DB write error gives the unchanged error message without the list

import { Logger } from '@nestjs/common';
import { Telegram } from 'telegraf';
import { GoogleSheetsService } from '../google-sheets/google-sheets.service';
import { SyncService } from './services/sync.service';
import { TelegramService } from './telegram.service';

const mockValuesGet = jest.fn();

jest.mock('googleapis', () => ({
  google: {
    sheets: () => ({ spreadsheets: { values: { get: mockValuesGet } } }),
  },
}));

type Place = 'button' | 'sheetChange' | 'newDictionary';

const PLACES: Place[] = ['button', 'sheetChange', 'newDictionary'];
const SHEET_URL = 'https://docs.google.com/spreadsheets/d/test-sheet/edit';
const HEADER = ['Word', 'Transcription', 'Translation', 'Example', 'Learned'];
const USER = { id: 42, is_bot: false, first_name: 'Test' };
const CHAT = { id: 42, type: 'private', first_name: 'Test' };

const PREFIX: Record<Place, string> = {
  button: '',
  sheetChange: '✅ Таблицю для «Англійська» оновлено!\n\n',
  newDictionary:
    '✅ Словник «Англійська» створено і зроблено активним!\n' +
    'Назву можна змінити в «📂 Мої словники».\n\n',
};

/** The success message as it was before the change. */
function counters(place: Place, added: number, total: number): string {
  return (
    PREFIX[place] +
    '✅ Синхронізація завершена\n\n' +
    `➕ Додано: ${added}\n` +
    '📝 Оновлено: 0\n' +
    '➖ Видалено: 0\n' +
    `📊 Всього в словнику «Англійська»: ${total}`
  );
}

const LIST_HEAD = '\n\n⚠️ Повторюються в таблиці:\n';

/** Sheet rows in columns B:F, without the header. */
function setSheet(...rows: string[][]) {
  mockValuesGet.mockResolvedValue({ data: { values: [HEADER, ...rows] } });
}

/** One row per word: [english]. */
function setWords(...words: string[]) {
  setSheet(...words.map((w) => [w, '', 'переклад']));
}

function createStand() {
  const dictionary = {
    id: 'd1',
    userId: BigInt(USER.id),
    name: 'Англійська',
    learnLang: 'en',
    nativeLang: 'uk',
    sheetUrl: SHEET_URL,
    lastSyncAt: null,
  };
  const words: any[] = [];

  const tx = {
    word: {
      createMany: jest.fn(async ({ data }) => {
        data.forEach((w: any) => words.push({ id: `w${words.length + 1}`, ...w }));
      }),
      update: jest.fn(async ({ where, data }) => {
        Object.assign(words.find((w) => w.id === where.id), data);
      }),
      deleteMany: jest.fn(),
    },
    dictionary: { update: jest.fn() },
  };
  const prisma = {
    dictionary: { findUnique: jest.fn(async () => dictionary) },
    word: { findMany: jest.fn(async () => words.map((w) => ({ ...w }))) },
    $transaction: jest.fn(async (work: any) => work(tx)),
  };
  const config = {
    get: (key: string) =>
      ({ 'telegram.apiKey': '1:test', 'googleSheets.apiKey': 'key', 'admin.telegramIds': [] })[key],
  };
  const dictionaryService = {
    getActive: jest.fn(async () => dictionary),
    get: jest.fn(async () => dictionary),
    getActiveId: jest.fn(async () => null),
    setActive: jest.fn(),
    setSheetUrl: jest.fn(),
    create: jest.fn(async () => dictionary),
    delete: jest.fn(),
  };
  const userService = { upsertUser: jest.fn() };
  const wordsService = { getStats: jest.fn(async () => ({ total: 0 })) };

  const sheets = new GoogleSheetsService(config as any);
  const sync = new SyncService(prisma as any, sheets);
  const service = new TelegramService(
    config as any,
    userService as any,
    sheets,
    wordsService as any,
    sync,
    {} as any,
    {} as any,
    dictionaryService as any,
  );
  const bot = (service as any).bot;
  bot.botInfo = { id: 1, is_bot: true, first_name: 'Bot', username: 'test_bot' };

  const calls: { method: string; payload: any }[] = [];
  jest.spyOn(Telegram.prototype, 'callApi').mockImplementation((async (method: string, payload: any) => {
    calls.push({ method, payload });
    return method === 'sendMessage' ? { message_id: calls.length, chat: CHAT } : true;
  }) as any);

  let updateId = 0;
  const sendText = (text: string) =>
    bot.handleUpdate({
      update_id: ++updateId,
      message: { message_id: 100 + updateId, date: 0, chat: CHAT, from: USER, text },
    });
  const pressInline = (data: string) =>
    bot.handleUpdate({
      update_id: ++updateId,
      callback_query: {
        id: String(updateId),
        from: USER,
        chat_instance: '1',
        data,
        message: { message_id: 50, date: 0, chat: CHAT, text: 'menu' },
      },
    });

  /** Runs a sync from one of the three places and returns the payload of the last editMessageText. */
  async function run(place: Place): Promise<any> {
    if (place === 'button') {
      await sendText('🔄 Синхронізувати');
    } else {
      await pressInline(place === 'sheetChange' ? `dict_url_${dictionary.id}` : 'dict_nn_en_uk');
      await sendText(SHEET_URL);
    }
    return calls.filter((c) => c.method === 'editMessageText').pop()?.payload;
  }

  return { run, words, tx };
}

beforeEach(() => {
  mockValuesGet.mockReset();
  for (const level of ['log', 'warn', 'error', 'debug'] as const) {
    jest.spyOn(Logger.prototype, level).mockImplementation(() => undefined);
  }
});

afterEach(() => {
  jest.restoreAllMocks();
});

describe.each(PLACES)('duplicate words after sync: %s', (place) => {
  it('lists a repeated word after the unchanged counters as plain text (AC-1, U-1)', async () => {
    setWords('Hello', ' hello ', '*a_b*', '*a_b*');

    const payload = await createStand().run(place);

    expect(payload.text).toBe(counters(place, 2, 2) + LIST_HEAD + '• hello\n• *a_b*');
    expect(payload.parse_mode).toBeUndefined();
  });

  it('counts fully identical rows as a repeat (EC-3)', async () => {
    setSheet(['cat', '[kæt]', 'кіт'], ['cat', '[kæt]', 'кіт']);

    const payload = await createStand().run(place);

    expect(payload.text).toBe(counters(place, 1, 1) + LIST_HEAD + '• cat');
  });

  it('shows each word once, lower case, in order of first appearance (AC-2)', async () => {
    setWords('Take off', 'Hello', 'cat', 'hello', ' HELLO ', 'take off');

    const payload = await createStand().run(place);

    expect(payload.text).toBe(
      counters(place, 3, 3) + '\n\n⚠️ Повторюються в таблиці:\n• take off\n• hello',
    );
  });

  it.each([
    [10, ''],
    [11, '\nі ще 1'],
    [25, '\nі ще 15'],
  ])('with %i repeated words shows 10 of them (AC-3)', async (count, tail) => {
    const names = Array.from({ length: count }, (_, i) => `word${i + 1}`);
    setWords(...names, ...names);

    const payload = await createStand().run(place);

    const items = names.slice(0, 10).map((n) => `• ${n}`).join('\n');
    expect(payload.text).toBe(counters(place, count, count) + LIST_HEAD + items + tail);
  });

  it.each<[string, string[][], number]>([
    ['no repeats', [['cat', '', 'кіт'], ['dog', '', 'пес']], 2],
    ['the second row is marked learned (EC-1)', [['cat', '', 'кіт'], ['cat', '', 'кіт', '', '+']], 1],
    ['words differ by inner spaces (EC-4)', [['take off', '', 'а'], ['take  off', '', 'б']], 2],
    ['a header only (EC-6)', [], 0],
  ])('keeps the old message: %s (AC-4)', async (_name, rows, total) => {
    setSheet(...rows);

    const payload = await createStand().run(place);

    expect(payload.text).toBe(counters(place, total, total));
  });

  it('keeps the old message for an empty sheet (AC-4, EC-6)', async () => {
    mockValuesGet.mockResolvedValue({ data: {} });

    const payload = await createStand().run(place);

    expect(payload.text).toBe(counters(place, 0, 0));
  });

  it('stores the last row of a repeated word and counts it once (AC-5)', async () => {
    setSheet(['cat', 'kat-1', 'кіт'], ['Cat', 'kat-2', 'кішка']);
    const stand = createStand();

    const payload = await stand.run(place);

    expect(stand.words).toEqual([
      expect.objectContaining({ english: 'cat', translation: 'кішка', transcription: 'kat-2' }),
    ]);
    expect(payload.text).toBe(counters(place, 1, 1) + LIST_HEAD + '• cat');
  });

  it.each([
    ['50 characters in full', 'a'.repeat(50), 'a'.repeat(50)],
    ['51 characters cut', 'a'.repeat(51), 'a'.repeat(50) + '…'],
    ['51 emoji cut without breaking one', '😀'.repeat(51), '😀'.repeat(50) + '…'],
  ])('shows %s (AC-6, U-1)', async (_name, word, shown) => {
    setWords(word, word);

    const payload = await createStand().run(place);

    expect(payload.text).toBe(counters(place, 1, 1) + LIST_HEAD + `• ${shown}`);
  });

  it('fits 11 words of 1000 characters into one Telegram message (AC-6, EC-7)', async () => {
    const letters = Array.from('abcdefghijk');
    const long = letters.map((l) => l.repeat(1000));
    setWords(...long, ...long);

    const payload = await createStand().run(place);

    const items = letters.slice(0, 10).map((l) => `• ${l.repeat(50)}…`).join('\n');
    expect(payload.text.length).toBeLessThanOrEqual(4096);
    expect(payload.text).toBe(counters(place, 11, 11) + LIST_HEAD + items + '\nі ще 1');
  });

  it('shows the unchanged error without the list when the sheet cannot be read (AC-7)', async () => {
    mockValuesGet.mockRejectedValue(new Error('sheet unavailable'));

    const payload = await createStand().run(place);

    expect(payload.text).toBe(
      '❌ Помилка синхронізації:\n' +
        'Не вдалося отримати дані з таблиці: sheet unavailable\n\n' +
        'Переконайся, що таблиця доступна за посиланням і слова стоять у колонці B.',
    );
  });

  it('shows the unchanged error without the list when the DB write fails (AC-7)', async () => {
    setWords('cat', 'cat');
    const stand = createStand();
    stand.tx.word.createMany.mockRejectedValue(new Error('db write failed'));

    const payload = await stand.run(place);

    expect(payload.text).toBe(
      '❌ Помилка синхронізації:\n' +
        'db write failed\n\n' +
        'Переконайся, що таблиця доступна за посиланням і слова стоять у колонці B.',
    );
  });
});

describe('repeated sync', () => {
  it('shows the list again when nothing changed in the dictionary (AC-1, EC-5)', async () => {
    setWords('cat', 'cat');
    const stand = createStand();
    await stand.run('button');

    const payload = await stand.run('button');

    expect(payload.text).toBe(counters('button', 0, 1) + LIST_HEAD + '• cat');
  });
});
