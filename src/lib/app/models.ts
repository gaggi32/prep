// The chat's and the runs' choices that Rust has limits for too (settings.rs).

/** How wide the chat can be, in CSS px. */
export const CHAT_WIDTHS = { min: 300, normal: 380, max: 900 };

/** How long Claude thinks before it answers in a chat: the same list as in settings.rs. */
export const CHAT_EFFORTS = ['low', 'medium', 'high'] as const;

// The models with a button of their own: [what Claude Code calls it, its name].

export const RUN_MODELS: [string, string][] = [
  ['opus', 'Opus'],
  ['sonnet', 'Sonnet'],
  ['fable', 'Fable'],
];

/** A chat can also do with a small, fast one. */
export const CHAT_MODELS: [string, string][] = [...RUN_MODELS, ['haiku', 'Haiku']];
