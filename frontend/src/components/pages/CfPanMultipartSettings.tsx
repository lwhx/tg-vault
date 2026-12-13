import { useTranslation } from 'react-i18next';

export interface CfPanMultipartConfig {
    enabled: boolean;
    thresholdMiB: number;
    retainFailed: boolean;
}

export const DEFAULT_CFPAN_MULTIPART: CfPanMultipartConfig = { enabled: false, thresholdMiB: 90, retainFailed: true };

export function CfPanMultipartSettings({ value, onChange, disabled = false }: {
    value: CfPanMultipartConfig;
    onChange: (next: CfPanMultipartConfig) => void;
    disabled?: boolean;
}) {
    const { t } = useTranslation();
    return <fieldset disabled={disabled} className="space-y-3 rounded-lg border border-border p-3">
        <label className="flex items-center gap-2">
            <input type="checkbox" checked={value.enabled} onChange={event => onChange({ ...value, enabled: event.target.checked })} />
            <span>{t('storageSettings.cfPanEnabled')}</span>
        </label>
        {value.enabled && <>
            <p className="text-sm text-muted-foreground">{t('storageSettings.cfPanHint')}</p>
            <label className="block">
                <span>{t('storageSettings.cfPanThreshold')}</span>
                <input className="block w-full rounded-md border border-border bg-background p-2" type="number" min={1} max={90} step={1}
                    value={Number.isFinite(value.thresholdMiB) ? value.thresholdMiB : ''} required
                    onChange={event => onChange({ ...value, thresholdMiB: event.target.valueAsNumber })} />
            </label>
            <label className="flex items-center gap-2">
                <input type="checkbox" checked={value.retainFailed} onChange={event => onChange({ ...value, retainFailed: event.target.checked })} />
                <span>{t('storageSettings.cfPanRetain')}</span>
            </label>
            <p className="text-sm text-muted-foreground">{t('storageSettings.cfPanRetainHint')}</p>
        </>}
    </fieldset>;
}
