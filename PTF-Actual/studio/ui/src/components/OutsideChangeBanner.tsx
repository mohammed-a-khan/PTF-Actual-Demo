/**
 * Said above a collection or scenario that changed outside the screen (Copilot in the chat, another tab):
 *  - shown at once (nothing unsaved here): what changed, Undo (the version shown before, to save) or OK;
 *  - unsaved changes here: their version or keep editing (a save then asks Reload / Overwrite).
 */
import React from 'react';
import { Alert, Button, Space } from 'antd';

export function OutsideChangeBanner({ what, summary, onUndo, onDismiss }: { what: string; summary: string; onUndo: () => void; onDismiss: () => void }) {
    return (
        <Alert type="info" showIcon style={{ margin: '8px 12px 0' }} role="status" data-testid="outside-change"
            message={`${what} was changed outside this screen (by Copilot or in another tab)${summary ? `: ${summary}` : ''}. It is shown here as saved.`}
            action={<Space size={6}>
                <Button size="small" onClick={onUndo}>Undo these changes</Button>
                <Button size="small" type="text" onClick={onDismiss}>OK</Button>
            </Space>} />
    );
}

export function OutsideConflictBanner({ what, onShowTheirs, onKeepMine }: { what: string; onShowTheirs: () => void; onKeepMine: () => void }) {
    return (
        <Alert type="warning" showIcon style={{ margin: '8px 12px 0' }} role="alert" data-testid="outside-conflict"
            message={`${what} was saved outside this screen (by Copilot or in another tab) while you have unsaved changes here.`}
            description="Show the saved version (your changes here are dropped), or keep editing yours (Save then asks whether to overwrite the saved version)."
            action={<Space direction="vertical" size={4}>
                <Button size="small" onClick={onShowTheirs}>Show the saved version</Button>
                <Button size="small" type="text" onClick={onKeepMine}>Keep mine</Button>
            </Space>} />
    );
}
