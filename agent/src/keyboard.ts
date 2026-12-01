/**
 * Telegram inline keyboard builder, same shape and behaviour as grammy's InlineKeyboard
 * (it serialises to { inline_keyboard: [...] }). Kept local so building buttons doesn't load
 * grammy; grammy itself is only imported when a bot token is configured.
 */
export type CallbackButton = { text: string; callback_data: string };

export class InlineKeyboard {
  constructor(public inline_keyboard: CallbackButton[][] = [[]]) {}

  /** Add a button to the current row. */
  text(text: string, data: string): this {
    const rows = this.inline_keyboard;
    if (!rows.length) rows.push([]);
    rows[rows.length - 1].push({ text, callback_data: data });
    return this;
  }

  /** Start a new row. */
  row(): this {
    this.inline_keyboard.push([]);
    return this;
  }
}
