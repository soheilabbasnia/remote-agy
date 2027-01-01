import React, { useEffect, useRef, useState } from 'react';
import type { JobRecord, LogStreamLine } from '@remote-agy/core';
import { SpinnerIcon, TerminalIcon } from './MonochromeIcons.js';

interface LiveConsoleDrawerProps {
  logs: LogStreamLine[];
  activeJob?: JobRecord;
  onCancelJob: (jobId: string) => void;
  onClear: () => void;
}

export function LiveConsoleDrawer({
  logs,
  activeJob,
  onCancelJob,
  onClear,
}: LiveConsoleDrawerProps) {
  const [open, setOpen] = useState(false);
  const [height, setHeight] = useState(220);
  const [elapsedSec, setElapsedSec] = useState(0);
  const scrollRef = useRef<HTMLDivElement>(null);

  useEffect(() => {
    if (activeJob) setOpen(true);
  }, [activeJob]);

  useEffect(() => {
    if (!activeJob) {
      setElapsedSec(0);
      return;
    }
    const startMs = Date.parse(activeJob.startedAt);
    const update = () => setElapsedSec(Math.max(0, Math.floor((Date.now() - startMs) / 1000)));
    update();
    const t = window.setInterval(update, 1000);
    return () => clearInterval(t);
  }, [activeJob]);

  useEffect(() => {
    if (open && scrollRef.current) {
      scrollRef.current.scrollTop = scrollRef.current.scrollHeight;
    }
  }, [logs, open]);

  const copyLogs = () => {
    const text = logs.map((l) => `[${l.ts}] [${l.stream}] ${l.line}`).join('\n');
    void navigator.clipboard.writeText(text);
  };

  return (
    <div
      className="border-t shrink-0 mb-[78px] md:mb-0"
      style={{
        backgroundColor: 'var(--bg-surface)',
        borderColor: 'var(--border-subtle)',
      }}
    >
      <div className="h-11 px-3 sm:px-5 flex items-center justify-between gap-2 text-xs sm:text-sm">
        <button
          type="button"
          onClick={() => setOpen((v) => !v)}
          className="flex items-center gap-1.5 sm:gap-2 font-mono whitespace-nowrap min-w-0"
          style={{ color: 'var(--text-primary)' }}
        >
          <TerminalIcon className="w-4 h-4 shrink-0" />
          <span>CONSOLE</span>
          {activeJob ? (
            <span className="inline-flex items-center gap-1 px-2 py-0.5 text-[11px] border rounded truncate" style={{ borderColor: 'var(--border-active)' }}>
              <SpinnerIcon className="w-3 h-3 shrink-0" />
              {activeJob.type} ({elapsedSec}s)
            </span>
          ) : (
            <span className="text-[11px] whitespace-nowrap" style={{ color: 'var(--text-muted)' }}>({logs.length})</span>
          )}
        </button>

        <div className="flex items-center gap-2">
          {activeJob && (
            <button
              type="button"
              onClick={() => onCancelJob(activeJob.id)}
              className="px-2.5 py-1 text-xs font-mono rounded border"
              style={{
                borderColor: 'var(--border-strong)',
                color: 'var(--text-primary)',
                backgroundColor: 'var(--bg-elevated)',
              }}
            >
              × Stop Job
            </button>
          )}
          {open && (
            <>
              <button
                type="button"
                onClick={() => setHeight((h) => (h === 220 ? 360 : 220))}
                className="px-2.5 py-1 text-xs font-mono rounded border"
                style={{ borderColor: 'var(--border-subtle)', color: 'var(--text-secondary)' }}
              >
                {height === 220 ? 'Expand' : 'Compact'}
              </button>
              <button
                type="button"
                onClick={copyLogs}
                className="px-2.5 py-1 text-xs font-mono rounded border"
                style={{ borderColor: 'var(--border-subtle)', color: 'var(--text-secondary)' }}
              >
                Copy
              </button>
              <button
                type="button"
                onClick={onClear}
                className="px-2.5 py-1 text-xs font-mono rounded border"
                style={{ borderColor: 'var(--border-subtle)', color: 'var(--text-secondary)' }}
              >
                Clear
              </button>
            </>
          )}
          <button
            type="button"
            onClick={() => setOpen((v) => !v)}
            className="px-2.5 py-1 text-xs font-mono"
            style={{ color: 'var(--text-secondary)' }}
          >
            {open ? 'Hide' : 'Show'}
          </button>
        </div>
      </div>

      {open && (
        <div
          ref={scrollRef}
          className="px-5 py-3 font-mono text-xs overflow-y-auto border-t space-y-1"
          style={{
            height: `${height}px`,
            backgroundColor: 'var(--bg-canvas)',
            borderColor: 'var(--border-subtle)',
          }}
        >
          {logs.length === 0 ? (
            <div style={{ color: 'var(--text-muted)' }}>Waiting for job output...</div>
          ) : (
            logs.map((entry, idx) => (
              <div key={idx} className="whitespace-pre-wrap break-all leading-relaxed">
                <span style={{ color: 'var(--text-muted)' }}>
                  {entry.ts.slice(11, 19)}{' '}
                </span>
                <span
                  style={{
                    color:
                      entry.stream === 'stderr'
                        ? 'var(--text-primary)'
                        : entry.stream === 'system'
                        ? 'var(--text-secondary)'
                        : 'var(--text-primary)',
                    fontWeight: entry.stream === 'stderr' ? 600 : 400,
                  }}
                >
                  {entry.stream === 'stderr' ? '[!] ' : ''}
                  {entry.line}
                </span>
              </div>
            ))
          )}
        </div>
      )}
    </div>
  );
}
