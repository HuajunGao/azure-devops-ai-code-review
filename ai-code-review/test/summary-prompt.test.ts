import { describe, expect, it } from 'vitest';

import { ChatCompletion } from '../chatCompletion';

describe('Summary prompt shaping', () => {
    it('uses compact summary instructions when line-by-line review is enabled', () => {
        const chat = new ChatCompletion(
            {} as any,
            true,
            true,
            true,
            [],
            16384,
            1.0,
            1.0,
            undefined,
            3,
            true
        ) as any;

        expect(chat.summarySystemPrompt).toContain('keep the narrative summary compact and non-duplicative');
        expect(chat.summarySystemPrompt).toContain('File Name');
        expect(chat.summarySystemPrompt).toContain('"filePriorities"');
    });

    it('does not force compact summary instructions when line-by-line review is disabled', () => {
        const chat = new ChatCompletion(
            {} as any,
            true,
            true,
            true,
            [],
            16384,
            1.0,
            1.0,
            undefined,
            1,
            false
        ) as any;

        expect(chat.summarySystemPrompt).toContain('Provide a fuller review summary');
        expect(chat.summarySystemPrompt).not.toContain('keep the narrative summary compact and non-duplicative');
    });
});
