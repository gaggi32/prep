// What was pasted, when it is files: copied in Explorer or Finder, or a
// picture such as a screenshot, which is in no file.

/** What browsers call a picture that has no name. */
const NAMELESS = /^image\.(png|jpe?g)$/i;

/** A text field takes text. Cells from a spreadsheet, say, are copied as text and as a picture. */
function wantsText(target: EventTarget | null, types: readonly string[]): boolean {
  return (
    target instanceof Element &&
    target.closest('input, textarea, select, [contenteditable]') !== null &&
    types.includes('text/plain')
  );
}

/** The files in a paste. They have to be taken out of the event while it happens. */
export function pastedFiles(data: DataTransfer | null, target: EventTarget | null): File[] {
  if (!data || wantsText(target, data.types)) return [];
  return Array.from(data.files);
}

/** A name for a pasted file; pictures without one get the time, to tell them apart. */
export function pastedName(name: string, at: Date): string {
  const nameless = NAMELESS.exec(name);
  if (nameless) {
    const time = [at.getHours(), at.getMinutes(), at.getSeconds()].map((n) => String(n).padStart(2, '0'));
    return `Pasted ${time.join('.')}.${nameless[1].toLowerCase()}`;
  }
  // macOS takes "ö" apart.
  return name.normalize('NFC');
}

/** A text as JSON in ASCII, all that a header can have. */
export const asciiJson = (text: string) =>
  JSON.stringify(text).replace(/[^ -~]/g, (c) => `\\u${c.charCodeAt(0).toString(16).padStart(4, '0')}`);
