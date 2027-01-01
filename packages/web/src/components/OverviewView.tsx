import React from 'react';
import type {
  AlertRecord,
  Device,
  JobType,
  R2BucketPublic,
  SnapshotRecord,
  VmRecord,
} from '@remote-agy/core';
import { AlertIcon, StatusDot } from './MonochromeIcons.js';

interface OverviewViewProps {
  devices: Device[];
  vms: VmRecord[];
  buckets: R2BucketPublic[];
  snapshots: SnapshotRecord[];
  alerts: AlertRecord[];
  oauthBanner: { jobId: string; profileName: string; url: string } | null;
  onDismissAlert: (id: string) => void;
  onClearOAuthBanner: () => void;
  onDispatchJob: (jobType: JobType, targetId?: string, params?: Record<string, unknown>, deviceId?: string) => void;
}

function daysUntil(iso: string): number {
  return Math.max(0, Math.ceil((Date.parse(iso) - Date.now()) / (1000 * 60 * 60 * 24)));
}

function formatSnapshotTime(iso: string): string {
  const d = new Date(iso);
  if (Number.isNaN(d.getTime())) return iso;
  const pad = (n: number) => String(n).padStart(2, '0');
  return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())} ${pad(d.getHours())}:${pad(d.getMinutes())}:${pad(d.getSeconds())}`;
}

function getSnapshotLabel(s: SnapshotRecord): string {
  const projectTag = s.tags?.find((t) => t.startsWith('project:'));
  if (projectTag) return projectTag.slice('project:'.length);
  if (s.tags && s.tags.length > 0) return s.tags[0]!;
  if (s.paths && s.paths.length > 0) {
    const p = s.paths[0]!.replace(/\/+$/, '');
    const parts = p.split('/');
    return parts[parts.length - 1] || p;
  }
  return s.shortId;
}

interface SnapshotGroup {
  key: string;
  time: string;
  hostname: string;
  items: SnapshotRecord[];
}

function groupSnapshotsByRun(snapshots: SnapshotRecord[], windowMs = 3 * 60 * 1000): SnapshotGroup[] {
  const sorted = [...snapshots].sort((a, b) => Date.parse(b.time) - Date.parse(a.time));
  const groups: SnapshotGroup[] = [];
  for (const s of sorted) {
    const ts = Date.parse(s.time);
    const last = groups[groups.length - 1];
    if (
      last &&
      last.hostname === s.hostname &&
      Math.abs(Date.parse(last.time) - ts) <= windowMs
    ) {
      last.items.push(s);
    } else {
      groups.push({
        key: `${s.hostname}-${s.id}`,
        time: s.time,
        hostname: s.hostname,
        items: [s],
      });
    }
  }
  return groups;
}

export function OverviewView({
  devices,
  vms,
  buckets,
  snapshots,
  alerts,
  oauthBanner,
  onDismissAlert,
  onClearOAuthBanner,
  onDispatchJob,
}: OverviewViewProps) {
  const totalQuotaGB = buckets.reduce((acc, b) => acc + b.quotaLimitGB, 0);
  const totalUsedGB = buckets.reduce((acc, b) => acc + b.usedBytes / 1024 ** 3, 0);
  const totalPct = totalQuotaGB > 0 ? Math.min(100, (totalUsedGB / totalQuotaGB) * 100) : 0;
  const primaryVmSlug = (vms.find((v) => v.primary) ?? vms[0])?.slug;

  const [openGroupKeys, setOpenGroupKeys] = React.useState<Record<string, boolean>>({});
  const snapshotGroups = React.useMemo(() => groupSnapshotsByRun(snapshots).slice(0, 12), [snapshots]);

  const toggleGroup = (key: string) => {
    setOpenGroupKeys((prev) => ({ ...prev, [key]: !prev[key] }));
  };

  return (
    <div className="space-y-6">
      {/* Live OAuth Banner */}
      {oauthBanner && (
        <div
          className="p-4 rounded border flex flex-col sm:flex-row sm:items-center justify-between gap-3"
          style={{
            backgroundColor: 'var(--bg-elevated)',
            borderColor: 'var(--border-strong)',
          }}
        >
          <div className="min-w-0">
            <div className="text-sm font-mono font-semibold">
              [OAUTH REQUIRED] Antigravity Login ({oauthBanner.profileName})
            </div>
            <div className="text-sm truncate" style={{ color: 'var(--text-secondary)' }}>
              {oauthBanner.url}
            </div>
          </div>
          <div className="flex items-center gap-2 shrink-0">
            <a
              href={oauthBanner.url}
              target="_blank"
              rel="noreferrer"
              className="px-3 py-1 text-sm font-medium rounded"
              style={{ backgroundColor: 'var(--cta-bg)', color: 'var(--cta-text)' }}
            >
              Open OAuth Link
            </a>
            <button
              type="button"
              onClick={onClearOAuthBanner}
              className="px-2.5 py-1.5 text-sm rounded border"
              style={{ borderColor: 'var(--border-subtle)', color: 'var(--text-secondary)' }}
            >
              Dismiss
            </button>
          </div>
        </div>
      )}

      {/* Quick Action Bar */}
      <div
        className="p-4 rounded border flex flex-wrap items-center justify-between gap-2"
        style={{ backgroundColor: 'var(--bg-surface)', borderColor: 'var(--border-subtle)' }}
      >
        <div className="flex flex-wrap items-center gap-2">
          <button
            type="button"
            onClick={() => onDispatchJob('sync_all')}
            className="px-3.5 py-2 text-sm font-medium rounded border transition-colors"
            style={{
              backgroundColor: 'var(--cta-bg)',
              color: 'var(--cta-text)',
              borderColor: 'var(--cta-bg)',
            }}
          >
            Sync All
          </button>

          <button
            type="button"
            onClick={() => {
              const client = devices.find((d) => d.role === 'client' && d.status !== 'offline');
              onDispatchJob('push', undefined, undefined, client?.id);
            }}
            className="px-3.5 py-2 text-sm font-medium rounded border transition-colors"
            style={{
              backgroundColor: 'var(--btn-sec-bg)',
              color: 'var(--btn-sec-text)',
              borderColor: 'var(--btn-sec-border)',
            }}
          >
            Client → Server
          </button>

          <button
            type="button"
            onClick={() => onDispatchJob('backup_vm', primaryVmSlug, primaryVmSlug ? { slug: primaryVmSlug } : undefined)}
            className="px-3.5 py-2 text-sm font-medium rounded border transition-colors"
            style={{
              backgroundColor: 'var(--btn-sec-bg)',
              color: 'var(--btn-sec-text)',
              borderColor: 'var(--btn-sec-border)',
            }}
          >
            Backup Server
          </button>

          <button
            type="button"
            onClick={() => onDispatchJob('provision_vm', primaryVmSlug, primaryVmSlug ? { slug: primaryVmSlug } : undefined)}
            className="px-3.5 py-2 text-sm font-medium rounded border transition-colors"
            style={{
              backgroundColor: 'var(--btn-sec-bg)',
              color: 'var(--btn-sec-text)',
              borderColor: 'var(--btn-sec-border)',
            }}
          >
            Start / Provision VM
          </button>

          <button
            type="button"
            onClick={() => onDispatchJob('restart_agy', primaryVmSlug, primaryVmSlug ? { slug: primaryVmSlug } : undefined)}
            className="px-3.5 py-2 text-sm font-medium rounded border transition-colors"
            style={{
              backgroundColor: 'var(--btn-sec-bg)',
              color: 'var(--btn-sec-text)',
              borderColor: 'var(--btn-sec-border)',
            }}
          >
            Restart agy
          </button>
        </div>
      </div>

      {/* Active Alerts */}
      {alerts.length > 0 && (
        <div className="space-y-2">
          <h2 className="text-sm font-mono uppercase tracking-wider" style={{ color: 'var(--text-muted)' }}>
            Active Alerts
          </h2>
          {alerts.map((a) => {
            const migMatch = a.kind === 'vm_migration_confirm' ? a.title.match(/^Migrate OK:\s*(\S+)\s*->\s*(\S+)/) : null;
            const oldSlug = migMatch?.[1];
            return (
              <div
                key={a.id}
                className="p-4 rounded border border-dashed flex items-start justify-between gap-3"
                style={{
                  backgroundColor: 'var(--bg-surface)',
                  borderColor: 'var(--text-secondary)',
                }}
              >
                <div className="flex items-start gap-2.5 min-w-0">
                  <AlertIcon className="w-4 h-4 mt-0.5 shrink-0" />
                  <div className="min-w-0">
                    <div className="text-sm font-semibold">{a.title}</div>
                    <div className="text-sm" style={{ color: 'var(--text-secondary)' }}>
                      {a.detail}
                    </div>
                  </div>
                </div>
                <div className="flex items-center gap-2 shrink-0">
                  {oldSlug && (
                    <button
                      type="button"
                      onClick={() => {
                        if (window.confirm(`Delete old Freestyle VM '${oldSlug}' permanently?`)) {
                          onDispatchJob('delete_vm', oldSlug, { slug: oldSlug });
                        }
                      }}
                      className="text-xs font-mono px-2.5 py-1 rounded"
                      style={{ backgroundColor: 'var(--cta-bg)', color: 'var(--cta-text)' }}
                    >
                      Delete {oldSlug}
                    </button>
                  )}
                  <button
                    type="button"
                    onClick={() => onDismissAlert(a.id)}
                    className="text-sm font-mono px-2 py-0.5 border rounded shrink-0"
                    style={{ borderColor: 'var(--border-subtle)', color: 'var(--text-secondary)' }}
                    title={oldSlug ? 'Keep old VM & dismiss' : 'Dismiss'}
                  >
                    {oldSlug ? 'Keep Old VM' : '×'}
                  </button>
                </div>
              </div>
            );
          })}
        </div>
      )}

      {/* Devices & VMs Grid */}
      <div className="grid grid-cols-1 md:grid-cols-2 gap-4">
        <div
          className="p-5 rounded border space-y-3"
          style={{ backgroundColor: 'var(--bg-surface)', borderColor: 'var(--border-subtle)' }}
        >
          <div className="flex items-center justify-between">
            <h2 className="text-sm font-mono uppercase tracking-wider" style={{ color: 'var(--text-muted)' }}>
              Connected Devices ({devices.length})
            </h2>
          </div>
          {devices.length === 0 ? (
            <div className="text-sm" style={{ color: 'var(--text-muted)' }}>
              No paired devices yet. Run <code className="font-mono">ragy pair</code> on your machine.
            </div>
          ) : (
            <div className="space-y-2">
              {devices.map((d) => (
                <div
                  key={d.id}
                  className="p-2.5 rounded border flex items-center justify-between gap-2"
                  style={{ backgroundColor: 'var(--bg-elevated)', borderColor: 'var(--border-subtle)' }}
                >
                  <div className="flex items-center gap-2.5 min-w-0">
                    <StatusDot state={d.status === 'online' ? 'online' : d.status === 'syncing' ? 'syncing' : 'offline'} />
                    <div className="min-w-0">
                      <div className="text-sm font-medium truncate">
                        {d.name}{' '}
                        <span className="font-mono text-[10px]" style={{ color: 'var(--text-muted)' }}>
                          [{d.role.toUpperCase()}]
                        </span>
                      </div>
                      <div className="text-[11px] font-mono truncate" style={{ color: 'var(--text-secondary)' }}>
                        {d.hostname} • {d.os}/{d.arch}
                        {d.activeAccount ? ` • agy:${d.activeAccount}` : ''}
                      </div>
                    </div>
                  </div>
                  <span className="text-[11px] font-mono shrink-0" style={{ color: 'var(--text-muted)' }}>
                    {d.status.toUpperCase()}
                  </span>
                </div>
              ))}
            </div>
          )}
        </div>

        {/* Freestyle VMs Summary */}
        <div
          className="p-5 rounded border space-y-3"
          style={{ backgroundColor: 'var(--bg-surface)', borderColor: 'var(--border-subtle)' }}
        >
          <h2 className="text-sm font-mono uppercase tracking-wider" style={{ color: 'var(--text-muted)' }}>
            Freestyle Cloud VMs ({vms.length})
          </h2>
          {vms.length === 0 ? (
            <div className="text-sm" style={{ color: 'var(--text-muted)' }}>
              No VMs registered yet. Add one in VMs, Accounts & Storage.
            </div>
          ) : (
            <div className="space-y-2">
              {vms.map((vm) => {
                const daysLeft = daysUntil(vm.expiresAt);
                const expiring = vm.status === 'expiring' || daysLeft <= 5;
                return (
                  <div
                    key={vm.id}
                    className="p-2.5 rounded border flex items-center justify-between gap-2"
                    style={{
                      backgroundColor: 'var(--bg-elevated)',
                      borderColor: expiring ? 'var(--text-secondary)' : 'var(--border-subtle)',
                      borderStyle: expiring ? 'dashed' : 'solid',
                    }}
                  >
                    <div className="flex items-center gap-2.5 min-w-0">
                      <StatusDot state={vm.status === 'online' ? 'online' : expiring ? 'warning' : 'offline'} />
                      <div className="min-w-0">
                        <div className="text-sm font-medium truncate">
                          {vm.slug}{' '}
                          {vm.primary && (
                            <span className="font-mono text-[10px] px-1 border rounded" style={{ borderColor: 'var(--border-active)' }}>
                              PRIMARY
                            </span>
                          )}
                        </div>
                        <div className="text-[11px] font-mono truncate" style={{ color: 'var(--text-secondary)' }}>
                          cron {vm.backupIntervalMin >= 60 ? `${Math.round(vm.backupIntervalMin / 60)}h` : `${vm.backupIntervalMin}m`} • expires {daysLeft}d
                        </div>
                      </div>
                    </div>
                    {expiring && (
                      <span className="text-[10px] font-mono font-semibold shrink-0">
                        [EXPIRING {daysLeft}D]
                      </span>
                    )}
                  </div>
                );
              })}
            </div>
          )}
        </div>
      </div>

      {/* Storage Pool Overview */}
      <div
        className="p-5 rounded border space-y-3"
        style={{ backgroundColor: 'var(--bg-surface)', borderColor: 'var(--border-subtle)' }}
      >
        <div className="flex items-center justify-between">
          <h2 className="text-sm font-mono uppercase tracking-wider" style={{ color: 'var(--text-muted)' }}>
            Backblaze Storage Pool ({totalUsedGB.toFixed(2)} / {totalQuotaGB.toFixed(1)} GB)
          </h2>
          <span className="text-sm font-mono" style={{ color: 'var(--text-secondary)' }}>
            {totalPct.toFixed(1)}%
          </span>
        </div>

        <div className="w-full h-2 rounded overflow-hidden" style={{ backgroundColor: 'var(--bg-elevated)' }}>
          <div
            className="h-full transition-all"
            style={{ width: `${totalPct}%`, backgroundColor: 'var(--text-primary)' }}
          />
        </div>

        {buckets.length > 0 && (
          <div className="grid grid-cols-1 sm:grid-cols-2 lg:grid-cols-3 gap-2 pt-1">
            {buckets.map((b) => {
              const usedGB = b.usedBytes / 1024 ** 3;
              const pct = Math.min(100, (usedGB / b.quotaLimitGB) * 100);
              return (
                <div
                  key={b.id}
                  className="p-2.5 rounded border space-y-1.5"
                  style={{
                    backgroundColor: 'var(--bg-elevated)',
                    borderColor: pct >= b.softThresholdPct ? 'var(--text-secondary)' : 'var(--border-subtle)',
                    borderStyle: pct >= b.softThresholdPct ? 'dashed' : 'solid',
                  }}
                >
                  <div className="flex items-center justify-between text-sm">
                    <span className="font-medium truncate">{b.label}</span>
                    <span className="font-mono text-[11px]" style={{ color: 'var(--text-secondary)' }}>
                      {usedGB.toFixed(2)}/{b.quotaLimitGB} GB
                    </span>
                  </div>
                  <div className="w-full h-1.5 rounded overflow-hidden" style={{ backgroundColor: 'var(--bg-canvas)' }}>
                    <div
                      className="h-full"
                      style={{ width: `${pct}%`, backgroundColor: 'var(--text-primary)' }}
                    />
                  </div>
                </div>
              );
            })}
          </div>
        )}
      </div>

      {/* Recent Snapshot Timeline */}
      <div
        className="p-5 rounded border space-y-3"
        style={{ backgroundColor: 'var(--bg-surface)', borderColor: 'var(--border-subtle)' }}
      >
        <h2 className="text-sm font-mono uppercase tracking-wider" style={{ color: 'var(--text-muted)' }}>
          Recent Restic Snapshots
        </h2>
        {snapshotGroups.length === 0 ? (
          <div className="text-sm" style={{ color: 'var(--text-muted)' }}>
            No snapshots recorded yet. Storage usage and snapshots update automatically after each backup.
          </div>
        ) : (
          <div className="space-y-2.5">
            {snapshotGroups.map((group) => {
              const isOpen = Boolean(openGroupKeys[group.key]);
              return (
                <div
                  key={group.key}
                  className="rounded border overflow-hidden"
                  style={{ borderColor: 'var(--border-subtle)', backgroundColor: 'var(--bg-elevated)' }}
                >
                  <div className="px-3.5 py-2.5 flex flex-wrap items-center justify-between gap-2">
                    <button
                      type="button"
                      onClick={() => toggleGroup(group.key)}
                      className="flex items-center gap-2.5 min-w-0 text-left flex-1"
                    >
                      <span
                        className="font-mono text-xs shrink-0 w-4 inline-flex justify-center"
                        style={{ color: 'var(--text-secondary)' }}
                      >
                        {isOpen ? '▾' : '▸'}
                      </span>
                      <span className="font-mono text-xs sm:text-sm font-semibold whitespace-nowrap">
                        {formatSnapshotTime(group.time)}
                      </span>
                      <span className="text-xs truncate" style={{ color: 'var(--text-secondary)' }}>
                        {group.hostname}
                      </span>
                      <span
                        className="px-1.5 py-0.5 text-[10px] font-mono rounded border shrink-0"
                        style={{
                          borderColor: 'var(--border-subtle)',
                          backgroundColor: 'var(--bg-surface)',
                          color: 'var(--text-muted)',
                        }}
                      >
                        {group.items.length} {group.items.length === 1 ? 'item' : 'items'}
                      </span>
                    </button>

                    <button
                      type="button"
                      onClick={() => {
                        if (
                          window.confirm(
                            `Restore all ${group.items.length} snapshots from ${formatSnapshotTime(group.time)}?`
                          )
                        ) {
                          for (const item of group.items) {
                            onDispatchJob('snapshot_restore', item.id);
                          }
                        }
                      }}
                      className="px-2.5 py-1.5 min-h-[34px] text-xs font-mono rounded border shrink-0"
                      style={{
                        backgroundColor: 'var(--btn-pri-bg)',
                        borderColor: 'var(--btn-pri-bg)',
                        color: 'var(--btn-pri-text)',
                      }}
                      title="Restore entire backup batch"
                    >
                      Restore All
                    </button>
                  </div>

                  {isOpen && (
                    <div
                      className="border-t divide-y"
                      style={{ borderColor: 'var(--border-subtle)', backgroundColor: 'var(--bg-surface)' }}
                    >
                      {group.items.map((s) => (
                        <div
                          key={s.id}
                          className="px-3.5 sm:px-6 py-2 flex items-center justify-between gap-2 text-xs sm:text-sm"
                          style={{ borderColor: 'var(--border-subtle)' }}
                        >
                          <div className="min-w-0 flex flex-wrap items-center gap-x-2 gap-y-0.5">
                            <span className="font-mono font-medium truncate">
                              {getSnapshotLabel(s)}
                            </span>
                            <span className="font-mono text-[11px]" style={{ color: 'var(--text-muted)' }}>
                              {s.shortId}
                            </span>
                            <span className="font-mono text-[11px]" style={{ color: 'var(--text-muted)' }}>
                              {formatSnapshotTime(s.time)}
                            </span>
                          </div>
                          <button
                            type="button"
                            onClick={() => onDispatchJob('snapshot_restore', s.id)}
                            className="px-2.5 py-1 min-h-[32px] text-xs font-mono rounded border shrink-0"
                            style={{
                              backgroundColor: 'var(--btn-sec-bg)',
                              borderColor: 'var(--btn-sec-border)',
                              color: 'var(--btn-sec-text)',
                            }}
                            title="Restore only this snapshot"
                          >
                            Restore
                          </button>
                        </div>
                      ))}
                    </div>
                  )}
                </div>
              );
            })}
          </div>
        )}
      </div>
    </div>
  );
}
