/**
 * Columns a person can widen or narrow by dragging the right edge of a header (or with the keyboard: focus the
 * handle, then ← / →). Widths are remembered per table in this browser; double-click a handle to go back to the default.
 */
import React from 'react';
import type { TableColumnsType } from 'antd';

const MIN = 48;
const MAX = 1600;

function readWidths(key: string): Record<string, number> {
    try { const v = JSON.parse(localStorage.getItem(`cs-studio-cols-${key}`) || '{}'); return v && typeof v === 'object' ? v : {}; } catch { return {}; }
}
function writeWidths(key: string, w: Record<string, number>): void {
    try { localStorage.setItem(`cs-studio-cols-${key}`, JSON.stringify(w)); } catch { /* private window: widths last for this visit */ }
}

type HeaderProps = React.ThHTMLAttributes<HTMLTableCellElement> & { width?: number; onResize?: (w: number) => void; onReset?: () => void; label?: string };

function ResizableHeader({ width, onResize, onReset, label, children, style, ...rest }: HeaderProps) {
    const start = React.useRef<{ x: number; w: number } | null>(null);
    if (!onResize || !width) return <th {...rest} style={style}>{children}</th>;
    const down = (e: React.PointerEvent<HTMLSpanElement>) => {
        e.preventDefault();
        e.stopPropagation();
        start.current = { x: e.clientX, w: width };
        (e.target as HTMLElement).setPointerCapture?.(e.pointerId);
    };
    const move = (e: React.PointerEvent<HTMLSpanElement>) => {
        if (!start.current) return;
        onResize(Math.min(MAX, Math.max(MIN, Math.round(start.current.w + e.clientX - start.current.x))));
    };
    const up = () => { start.current = null; };
    return (
        <th {...rest} style={{ ...style, position: 'relative' }}>
            {children}
            <span role="separator" aria-orientation="vertical" aria-label={`Resize the ${label ?? ''} column`.replace('  ', ' ')} aria-valuenow={width} tabIndex={0}
                className="col-resize-handle" title="Drag to resize; double-click for the default width"
                onPointerDown={down} onPointerMove={move} onPointerUp={up} onPointerCancel={up}
                onClick={(e) => e.stopPropagation()}
                onDoubleClick={(e) => { e.stopPropagation(); onReset?.(); }}
                onKeyDown={(e) => {
                    if (e.key === 'ArrowLeft' || e.key === 'ArrowRight') { e.preventDefault(); e.stopPropagation(); onResize(Math.min(MAX, Math.max(MIN, width + (e.key === 'ArrowRight' ? 16 : -16)))); }
                }} />
        </th>
    );
}

/**
 * Wraps a table's columns so each can be resized. Every column needs a `key` (or a string `dataIndex`) and a default
 * `width`. Use: const rc = useResizableColumns('work-items', columns); <Table columns={rc.columns} components={rc.components} tableLayout="fixed" scroll={{ x: rc.total }} />
 */
export function useResizableColumns<T>(tableKey: string, columns: TableColumnsType<T>) {
    const [widths, setWidths] = React.useState<Record<string, number>>(() => readWidths(tableKey));
    const save = React.useRef<ReturnType<typeof setTimeout>>();
    const update = React.useCallback((id: string, w: number | undefined) => {
        setWidths((cur) => {
            const next = { ...cur };
            if (w === undefined) delete next[id]; else next[id] = w;
            clearTimeout(save.current);
            save.current = setTimeout(() => writeWidths(tableKey, next), 300);
            return next;
        });
    }, [tableKey]);
    const out = React.useMemo(() => columns.map((c) => {
        const id = String(c.key ?? ((c as { dataIndex?: unknown }).dataIndex as string | undefined) ?? '');
        const base = typeof c.width === 'number' ? c.width : undefined;
        if (!id || base === undefined) return c;
        const width = widths[id] ?? base;
        return {
            ...c,
            width,
            onHeaderCell: () => ({ width, label: typeof c.title === 'string' ? c.title : id, onResize: (w: number) => update(id, w), onReset: () => update(id, undefined) }) as React.HTMLAttributes<HTMLElement>,
        };
    }), [columns, widths, update]);
    const total = out.reduce((n, c) => n + (typeof c.width === 'number' ? c.width : 0), 0);
    // An empty last column without a width takes the space left over, so a dragged column ends exactly where it was
    // dropped (otherwise the table spreads the spare width over every column).
    out.push({ key: '__fill', title: '', className: 'col-filler', render: () => null } as (typeof out)[number]);
    return { columns: out as TableColumnsType<T>, components: { header: { cell: ResizableHeader } }, total, reset: () => { setWidths({}); writeWidths(tableKey, {}); } };
}
