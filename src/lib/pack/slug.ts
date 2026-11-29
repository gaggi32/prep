/** Heading text → anchor: the rule the guide renderer and the pack check share. */
export function slug(heading: string): string {
  return heading
    .toLowerCase()
    .replace(/\{\{.*?\}\}/g, '')
    .replace(/[^\p{L}\p{N}\s-]/gu, '')
    .trim()
    .replace(/\s+/g, '-');
}
