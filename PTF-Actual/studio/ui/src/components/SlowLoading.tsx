/** A screen's first load: a spinner, and after a few seconds why it can take a while (not a page that looks stuck). */
import React from 'react';
import { Space, Spin, Typography } from 'antd';

export function SlowLoading({ what = 'the run reports', panel = true }: { what?: string; panel?: boolean }) {
    const [slow, setSlow] = React.useState(false);
    React.useEffect(() => { const t = setTimeout(() => setSlow(true), 3000); return () => clearTimeout(t); }, []);
    const body = (
        <Space direction="vertical" size={6} role="status" aria-live="polite">
            <Space size={10}><Spin size="small" /><span>Reading {what}…</span></Space>
            {slow && <Typography.Text type="secondary" style={{ fontSize: 12 }}>
                The first time each report is read in full; after that only changed reports are read again, so later visits are quick.
                This is slower when the repository is on a network drive.
            </Typography.Text>}
        </Space>
    );
    return panel ? <div className="panel" style={{ padding: 24 }}>{body}</div> : <div style={{ padding: 24 }}>{body}</div>;
}
