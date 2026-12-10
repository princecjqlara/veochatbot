// New rows are written with the VEO prefix. Rows saved by the historical build
// still carry the legacy prefix, so parsing accepts both forever.
const MESSAGE_SEQUENCE_PREFIX = '__VEO_MESSAGE_SEQUENCE_V1__';
const LEGACY_MESSAGE_SEQUENCE_PREFIX = '__TOKKO_MESSAGE_SEQUENCE_V1__';
const MESSAGE_SEQUENCE_PREFIXES = [MESSAGE_SEQUENCE_PREFIX, LEGACY_MESSAGE_SEQUENCE_PREFIX];

function stripMessageSequencePrefix(messageText: string): string | null {
    const prefix = MESSAGE_SEQUENCE_PREFIXES.find((candidate) => messageText.startsWith(candidate));
    return prefix ? messageText.slice(prefix.length) : null;
}

export type CampaignMessagePart = {
    text: string;
    templateName?: string | null;
    templateLanguage?: string | null;
};

function normalizeTemplateValue(value: unknown): string | null {
    return typeof value === 'string' && value.trim() ? value.trim() : null;
}

export function normalizeCampaignMessagePartObjects(parts: unknown): CampaignMessagePart[] {
    if (!Array.isArray(parts)) {
        return [];
    }

    return parts
        .map((part): CampaignMessagePart | null => {
            if (typeof part === 'string') {
                const text = part.trim();
                return text ? { text } : null;
            }

            if (!part || typeof part !== 'object') {
                return null;
            }

            const record = part as Record<string, unknown>;
            const text = typeof record.text === 'string'
                ? record.text.trim()
                : typeof record.messageText === 'string'
                    ? record.messageText.trim()
                    : '';

            if (!text) {
                return null;
            }

            return {
                text,
                templateName: normalizeTemplateValue(record.templateName),
                templateLanguage: normalizeTemplateValue(record.templateLanguage)
            };
        })
        .filter((part): part is CampaignMessagePart => part !== null);
}

export function normalizeCampaignMessageParts(parts: unknown): string[] {
    return normalizeCampaignMessagePartObjects(parts).map((part) => part.text);
}

export function serializeCampaignMessageSequence(parts: unknown): string {
    const normalizedParts = normalizeCampaignMessagePartObjects(parts);
    const hasPerPartTemplate = normalizedParts.some((part) => part.templateName || part.templateLanguage);
    const normalized = normalizedParts.map((part) => part.text);
    if (normalized.length <= 1) {
        if (hasPerPartTemplate) {
            return `${MESSAGE_SEQUENCE_PREFIX}${JSON.stringify(normalizedParts)}`;
        }
        return normalizedParts[0]?.text || '';
    }

    return `${MESSAGE_SEQUENCE_PREFIX}${JSON.stringify(
        hasPerPartTemplate ? normalizedParts : normalized
    )}`;
}

export function parseCampaignMessageParts(messageText: string | null | undefined): CampaignMessagePart[] {
    if (!messageText) {
        return [];
    }

    if (stripMessageSequencePrefix(messageText) === null) {
        return [{ text: messageText }];
    }

    try {
        const serialized = stripMessageSequencePrefix(messageText)!;
        const parsed = JSON.parse(serialized);
        return normalizeCampaignMessagePartObjects(parsed);
    } catch {
        return [{ text: messageText }];
    }
}

export function parseCampaignMessageSequence(messageText: string | null | undefined): string[] {
    return parseCampaignMessageParts(messageText).map((part) => part.text);
}

export function getCampaignMessagePreview(messageText: string | null | undefined): string {
    const parts = parseCampaignMessageSequence(messageText);
    if (parts.length === 0) {
        return '';
    }

    if (parts.length === 1) {
        return parts[0];
    }

    return parts.map((part, index) => `${index + 1}. ${part}`).join(' / ');
}
