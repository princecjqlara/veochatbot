import { describe, expect, it } from 'vitest';
import {
    getCampaignMessagePreview,
    normalizeCampaignMessageParts,
    parseCampaignMessageParts,
    parseCampaignMessageSequence,
    serializeCampaignMessageSequence
} from '../campaign-message-sequence';

describe('campaign message sequences', () => {
    it('normalizes blank and non-string parts', () => {
        expect(normalizeCampaignMessageParts([' first ', '', 12, 'second'])).toEqual(['first', 'second']);
    });

    it('keeps single messages backward compatible', () => {
        const serialized = serializeCampaignMessageSequence(['Only one']);

        expect(serialized).toBe('Only one');
        expect(parseCampaignMessageSequence(serialized)).toEqual(['Only one']);
    });

    it('round-trips multiple ordered messages', () => {
        const serialized = serializeCampaignMessageSequence(['Send this', 'Then this', 'Then this too']);

        expect(parseCampaignMessageSequence(serialized)).toEqual(['Send this', 'Then this', 'Then this too']);
        expect(getCampaignMessagePreview(serialized)).toBe('1. Send this / 2. Then this / 3. Then this too');
    });

    it('round-trips ordered messages with per-message templates', () => {
        const serialized = serializeCampaignMessageSequence([
            { text: 'Send this', templateName: 'general_msg_v1', templateLanguage: 'en_US' },
            { text: 'Then this', templateName: 'general_notice_v1', templateLanguage: 'en_US' }
        ]);

        expect(parseCampaignMessageParts(serialized)).toEqual([
            { text: 'Send this', templateName: 'general_msg_v1', templateLanguage: 'en_US' },
            { text: 'Then this', templateName: 'general_notice_v1', templateLanguage: 'en_US' }
        ]);
        expect(parseCampaignMessageSequence(serialized)).toEqual(['Send this', 'Then this']);
    });

    it('writes the VEO prefix and still parses rows saved by the historical build', () => {
        const serialized = serializeCampaignMessageSequence(['Send this', 'Then this']);
        expect(serialized.startsWith('__VEO_MESSAGE_SEQUENCE_V1__')).toBe(true);
        expect(serialized).not.toContain('TOKKO');

        const legacy = '__TOKKO_MESSAGE_SEQUENCE_V1__' + serialized.slice('__VEO_MESSAGE_SEQUENCE_V1__'.length);
        expect(parseCampaignMessageSequence(legacy)).toEqual(['Send this', 'Then this']);

        const legacySingle = '__TOKKO_MESSAGE_SEQUENCE_V1__' + JSON.stringify([{ text: 'Historical part' }]);
        expect(parseCampaignMessageSequence(legacySingle)).toEqual(['Historical part']);
    });
});
