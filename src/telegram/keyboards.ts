import { InlineKeyboard } from 'grammy';

export interface PageSlice<T> {
  items: T[];
  page: number;
  pages: number;
}

export function paginate<T>(all: T[], page: number, perPage: number): PageSlice<T> {
  const pages = Math.max(1, Math.ceil(all.length / perPage));
  const p = Math.min(Math.max(0, page), pages - 1);
  return { items: all.slice(p * perPage, (p + 1) * perPage), page: p, pages };
}

/** Appends `⬅️  2/5  ➡️` to the keyboard when there is more than one page. */
export function addPager(kb: InlineKeyboard, page: number, pages: number, data: (page: number) => string): InlineKeyboard {
  if (pages <= 1) return kb;
  kb.row();
  kb.text(page > 0 ? '⬅️' : ' ', page > 0 ? data(page - 1) : 'noop');
  kb.text(`${page + 1}/${pages}`, 'noop');
  kb.text(page < pages - 1 ? '➡️' : ' ', page < pages - 1 ? data(page + 1) : 'noop');
  return kb;
}

/** Callback data is limited to 64 bytes by Telegram. */
export function cb(...parts: Array<string | number>): string {
  const data = parts.join(':');
  if (Buffer.byteLength(data) > 64) throw new Error(`callback data too long: ${data}`);
  return data;
}
