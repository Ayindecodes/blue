/**
 * The panel prints naive timestamps (`2026-10-07 20:35:40`). They were verified to be UTC; the
 * offset stays configurable in case the platform changes its server timezone.
 */
export class PanelClock {
  constructor(private readonly offsetMinutes = 0) {}

  format(date: Date): string {
    const shifted = new Date(date.getTime() + this.offsetMinutes * 60_000);
    return shifted.toISOString().slice(0, 19).replace('T', ' ');
  }

  parse(text: string): Date | null {
    const trimmed = text.trim();
    // Blue SMS uses ISO-8601 with offset; also accept naive "YYYY-MM-DD HH:MM:SS".
    const iso = Date.parse(trimmed);
    if (!Number.isNaN(iso)) return new Date(iso - this.offsetMinutes * 60_000);
    const m = trimmed.match(/^(\d{4})-(\d{2})-(\d{2})[ T](\d{2}):(\d{2}):(\d{2})$/);
    if (!m) return null;
    const utc = Date.UTC(+m[1]!, +m[2]! - 1, +m[3]!, +m[4]!, +m[5]!, +m[6]!);
    return new Date(utc - this.offsetMinutes * 60_000);
  }
}
