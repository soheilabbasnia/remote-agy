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
  onLogout,
}: TopBarProps) {
  const onlineCount = devices.filter((d) => d.status !== 'offline').length;
  const primaryVm = vms.find((v) => v.primary) ?? vms[0];

  return (
    <header
      className="h-14 px-3 sm:px-5 flex items-center justify-between gap-2 border-b shrink-0"
      style={{
        backgroundColor: 'var(--bg-surface)',
        borderColor: 'var(--border-subtle)',
      }}
    >
      <div className="flex items-center gap-3 min-w-0">
        <span className="inline-flex items-center gap-2 font-mono text-base font-semibold tracking-tight whitespace-nowrap">
          <svg
            className="w-5 h-5 shrink-0"
            viewBox="0 0 32 32"
            fill="none"
            aria-hidden="true"
          >
            <rect
              x="1"
              y="1"
              width="30"
              height="30"
              rx="7"
              stroke="currentColor"
              strokeOpacity="0.25"
              strokeWidth="1.5"
            />
            <path
              d="M9 11.5L14 16L9 20.5"
              stroke="currentColor"
              strokeWidth="2.25"
              strokeLinecap="round"
              strokeLinejoin="round"
            />
            <path
              d="M16 20.5H23"
              stroke="currentColor"
              strokeWidth="2.25"
              strokeLinecap="round"
            />
            <circle cx="21.5" cy="11.5" r="2.25" fill="currentColor" />
          </svg>
          Remote Antigravity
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

      <div className="flex items-center gap-1.5 sm:gap-2.5 shrink-0">
        <button
          type="button"
          onClick={onToggleTheme}
          className="px-2.5 sm:px-3.5 py-2 min-h-[38px] text-xs sm:text-sm font-mono rounded border transition-colors"
          style={{
            backgroundColor: 'var(--btn-sec-bg)',
            borderColor: 'var(--btn-sec-border)',
            color: 'var(--text-secondary)',
          }}
          title="Toggle Dark / Light Monochrome"
        >
          {theme === 'dark' ? 'LIGHT' : 'DARK'}
        </button>

        {activeJob && (
          <span
            className="hidden sm:inline-flex items-center gap-1.5 px-2.5 py-1.5 text-xs font-mono rounded border"
            style={{
              backgroundColor: 'var(--bg-elevated)',
              borderColor: 'var(--border-active)',
              color: 'var(--text-primary)',
            }}
          >
            <SpinnerIcon className="w-3.5 h-3.5" />
            {activeJob.type}
          </span>
        )}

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
