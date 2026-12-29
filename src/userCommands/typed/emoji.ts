const UNICODE = new RegExp('^\\p{RGI_Emoji}$', 'v');
const CUSTOM = /^<a?:\w{2,32}:(\d{17,20})>$/;
const VARIANT = '\ufe0f';

/** The ID of a custom emoji, or the emoji itself without its invisible style character. */
export function emojiKey(emoji: string): string {
    return CUSTOM.exec(emoji)?.[1] ?? emoji.replaceAll(VARIANT, '');
}

export function customEmojiId(emoji: string): string | undefined {
    return CUSTOM.exec(emoji)?.[1];
}

export function isEmoji(text: string): boolean {
    return CUSTOM.test(text) || UNICODE.test(text) || UNICODE.test(text + VARIANT);
}

/** The form that Discord accepts as a reaction. */
export function toReaction(emoji: string): string {
    return CUSTOM.test(emoji) || UNICODE.test(emoji) ? emoji : emoji + VARIANT;
}
