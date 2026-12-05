import React from 'react';

export function StatusDot({
  state,
}: {
  state: 'online' | 'offline' | 'syncing' | 'warning';
}) {
  if (state === 'online') {
    return (
      <span
        className="inline-block w-2 h-2 rounded-full shrink-0"
        style={{ backgroundColor: 'var(--text-primary)' }}
        title="Online / Synced"
      />
    );
  }
  if (state === 'syncing') {
    return (
      <span
        className="inline-block w-2 h-2 rounded-full shrink-0 mono-pulse"
        style={{ backgroundColor: 'var(--text-primary)' }}
        title="Syncing / Running"
      />
    );
  }
  if (state === 'warning') {
    return (
      <span
        className="inline-block w-2 h-2 rounded-full shrink-0 border border-dashed"
        style={{ borderColor: 'var(--text-secondary)' }}
        title="Modified / Warning"
      />
    );
  }
  return (
    <span
      className="inline-block w-2 h-2 rounded-full shrink-0"
      style={{ border: '1.5px solid var(--text-muted)', backgroundColor: 'transparent' }}
      title="Offline / Idle"
    />
  );
}

export function SpinnerIcon({ className = 'w-3.5 h-3.5' }: { className?: string }) {
  return (
    <svg className={`${className} animate-spin`} viewBox="0 0 24 24" fill="none">
      <circle cx="12" cy="12" r="9" stroke="currentColor" strokeOpacity="0.25" strokeWidth="2.5" />
      <path d="M12 3a9 9 0 0 1 9 9" stroke="currentColor" strokeWidth="2.5" strokeLinecap="round" />
    </svg>
  );
}

export function CheckIcon({ className = 'w-3.5 h-3.5' }: { className?: string }) {
  return (
    <svg className={className} viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2.2">
      <path d="M5 13l4 4L19 7" strokeLinecap="round" strokeLinejoin="round" />
    </svg>
  );
}

export function AlertIcon({ className = 'w-3.5 h-3.5' }: { className?: string }) {
  return (
    <svg className={className} viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2">
      <circle cx="12" cy="12" r="9" />
      <path d="M12 8v5M12 16h.01" strokeLinecap="round" />
    </svg>
  );
}

export function TerminalIcon({ className = 'w-4 h-4' }: { className?: string }) {
  return (
    <svg className={className} viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.8">
      <rect x="3" y="4" width="18" height="16" rx="2" />
      <path d="M7 9l3 3-3 3M12 15h5" strokeLinecap="round" strokeLinejoin="round" />
    </svg>
  );
}
