/**
 * The model an agent conversation or mission uses: Auto (Copilot chooses) or one of the models the signed-in
 * account offers (with its premium-request multiplier), limited to the models the repository's agent policy allows.
 * With an organisation's own endpoint, its model or deployment name is typed.
 */
import React from 'react';
import { AutoComplete, Select, Tooltip } from 'antd';
import type { AgentStatus } from '../api';

export const NEXT_MODEL_KEY = 'cs-studio-agent-next-model';

/** The model chosen for new conversations on this computer ('' : the Studio's setting). */
export function nextModel(): string { try { return localStorage.getItem(NEXT_MODEL_KEY) ?? ''; } catch { return ''; } }
export function saveNextModel(m: string): void { try { if (m) localStorage.setItem(NEXT_MODEL_KEY, m); else localStorage.removeItem(NEXT_MODEL_KEY); } catch { /* private window */ } }

export function modelOptions(status: AgentStatus | null): Array<{ value: string; label: string; disabled?: boolean }> {
    const allowed = status?.policy?.models?.length ? new Set(status.policy.models) : null;
    const list = (status?.models ?? []).filter((m) => !allowed || allowed.has(m.id)).map((m) => ({
        value: m.id, label: `${m.name}${typeof m.multiplier === 'number' ? ` · ${m.multiplier === 0 ? 'included' : `×${m.multiplier}`}` : ''}`, ...(m.enabled === false ? { disabled: true } : {}),
    }));
    return [...(!allowed || allowed.has('auto') ? [{ value: 'auto', label: 'Auto (Copilot chooses)' }] : []), ...list];
}

export function ModelPicker({ status, value, onChange, disabled, width = 220, label = 'Model' }: { status: AgentStatus | null; value: string; onChange: (m: string) => void; disabled?: boolean; width?: number; label?: string }) {
    const custom = (status?.effective ?? status?.settings)?.provider === 'custom';
    const opts = modelOptions(status);
    // A model of an earlier choice the account no longer lists: still shown, by its name.
    const shown = value && !opts.some((o) => o.value === value) ? [...opts, { value, label: value }] : opts;
    const tip = custom ? 'The model or deployment name of your organisation\'s endpoint' : 'The model for this conversation (×n: premium requests per message). Auto lets Copilot choose.';
    return <Tooltip title={tip}>
        {custom
            ? <AutoComplete size="small" style={{ width }} value={value} disabled={disabled} aria-label={label} options={shown.filter((o) => o.value !== 'auto')} onChange={(v) => onChange(String(v))} />
            : <Select size="small" style={{ width }} value={value || 'auto'} disabled={disabled} aria-label={label} options={shown} onChange={onChange} showSearch optionFilterProp="label" />}
    </Tooltip>;
}
