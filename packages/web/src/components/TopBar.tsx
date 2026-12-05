import React from 'react';
import type { Device, JobRecord, VmRecord } from '@remote-agy/core';
import { SpinnerIcon, StatusDot } from './MonochromeIcons.js';

interface TopBarProps {
  connected: boolean;
  devices: Device[];
  vms: VmRecord[];
  activeJob?: JobRecord;
  theme: 'dark' | 'light';
  onToggleTheme: () => void;
  onSyncAll: () => void;
  onOpenWizard: () => void;
  onLogout?: () => void;
}

export function TopBar({
  connected,
  devices,
  vms,
  activeJob,
  theme,
  onToggleTheme,
  onSyncAll,
  onOpenWizard,
  onLogout,
}: TopBarProps) {
  const onlineCount = devices.filter((d) => d.status !== 'offline').length;
  const primaryVm = vms.find((v) => v.primary) ?? vms[0];

  return (
    <header
      className="h-14 px-5 flex items-center justify-between border-b shrink-0"
      style={{
        backgroundColor: 'var(--bg-surface)',
        borderColor: 'var(--border-subtle)',
      }}
    >
      <div className="flex items-center gap-3 min-w-0">
        <span className="font-mono text-base font-semibold tracking-tight whitespace-nowrap">
          remote-agy <span style={{ color: 'var(--text-muted)' }}>v2.0</span>
        </span>

        <div className="hidden sm:flex items-center gap-2">
          <span
            className="inline-flex items-center gap-1.5 px-2.5 py-1 text-xs font-mono border rounded"
            style={{
              borderColor: 'var(--border-subtle)',
              backgroundColor: 'var(--bg-elevated)',
              color: 'var(--text-secondary)',
            }}
          >
            <StatusDot state={connected ? 'online' : 'offline'} />
            {connected ? `${onlineCount} agent${onlineCount === 1 ? '' : 's'}` : 'disconnected'}
          </span>

          {primaryVm && (
            <span
              className="inline-flex items-center gap-1.5 px-2.5 py-1 text-xs font-mono border rounded truncate max-w-[180px]"
              style={{
                borderColor:
                  primaryVm.status === 'expiring' ? 'var(--text-secondary)' : 'var(--border-subtle)',
                borderStyle: primaryVm.status === 'expiring' ? 'dashed' : 'solid',
                backgroundColor: 'var(--bg-elevated)',
                color: 'var(--text-secondary)',
              }}
              title={`Primary VM: ${primaryVm.slug}`}
            >
              <StatusDot state={primaryVm.status === 'online' ? 'online' : primaryVm.status === 'expiring' ? 'warning' : 'offline'} />
              {primaryVm.slug}
            </span>
          )}
        </div>
      </div>

      <div className="flex items-center gap-2.5 shrink-0">
        <button
          type="button"
          onClick={onOpenWizard}
          className="px-3.5 py-2 text-sm rounded border transition-colors"
          style={{
            backgroundColor: 'var(--btn-sec-bg)',
            borderColor: 'var(--btn-sec-border)',
            color: 'var(--btn-sec-text)',
          }}
        >
          Setup
        </button>

        <button
          type="button"
          onClick={onToggleTheme}
          className="px-3.5 py-2 text-sm font-mono rounded border transition-colors"
          style={{
            backgroundColor: 'var(--btn-sec-bg)',
            borderColor: 'var(--btn-sec-border)',
            color: 'var(--text-secondary)',
          }}
          title="Toggle Dark / Light Monochrome"
        >
          {theme === 'dark' ? 'LIGHT' : 'DARK'}
        </button>

        <button
          type="button"
          onClick={onSyncAll}
          disabled={Boolean(activeJob)}
          className="px-3.5 py-2 text-sm font-medium rounded inline-flex items-center gap-1.5 transition-opacity disabled:opacity-50"
          style={{
            backgroundColor: 'var(--cta-bg)',
            color: 'var(--cta-text)',
          }}
        >
          {activeJob ? <SpinnerIcon className="w-3.5 h-3.5" /> : null}
          {activeJob ? 'Syncing...' : 'Sync All'}
        </button>

        {onLogout && (
          <button
            type="button"
            onClick={onLogout}
            className="px-3 py-2 text-xs font-mono rounded border transition-colors"
            style={{
              backgroundColor: 'var(--btn-sec-bg)',
              borderColor: 'var(--btn-sec-border)',
              color: 'var(--text-secondary)',
            }}
            title="Sign out"
          >
            Out
          </button>
        )}
      </div>
    </header>
  );
}
