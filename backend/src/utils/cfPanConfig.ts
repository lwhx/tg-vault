export interface CfPanMultipartConfig {
    enabled: boolean;
    thresholdMiB: number;
    retainFailed: boolean;
}
export function normalizeCfPanMultipartConfig(value?: unknown): CfPanMultipartConfig {
    if (value === undefined) return { enabled: false, thresholdMiB: 90, retainFailed: true };
    if (!value || typeof value !== 'object' || Array.isArray(value)) throw new Error('Invalid CF-Pan multipart settings');
    const input = value as Record<string, unknown>;
    if (Object.keys(input).some(key => !['enabled', 'thresholdMiB', 'retainFailed'].includes(key))
        || typeof input.enabled !== 'boolean' || typeof input.retainFailed !== 'boolean'
        || typeof input.thresholdMiB !== 'number' || !Number.isInteger(input.thresholdMiB)
        || input.thresholdMiB < 1 || input.thresholdMiB > 90) {
        throw new Error('CF-Pan multipart threshold must be an integer between 1 and 90 MiB');
    }
    return { enabled: input.enabled, thresholdMiB: input.thresholdMiB, retainFailed: input.retainFailed };
}
