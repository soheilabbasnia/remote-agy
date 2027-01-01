import React, { useEffect, useMemo, useState } from 'react';
import type { Device, JobType, Project, R2BucketPublic } from '@remote-agy/core';
import type { FsEntry } from '../lib/store.js';

interface ProjectsViewProps {
  projects: Project[];
  buckets: R2BucketPublic[];
  devices: Device[];
  fsList: { path: string; entries: FsEntry[]; error?: string } | null;
  fsPick: { entries: FsEntry[]; error?: string } | null;
  onBrowseFs: (deviceId: string, dirPath: string) => void;
  onPickFs: (deviceId: string) => void;
  onClearFsPick: () => void;
  onAddProject: (input: {
    localPath: string;
    vmPath?: string;
    name?: string;
    bucketId?: string;
    type?: 'git' | 'folder';
    envFiles?: string[];
  }) => Promise<unknown>;
  onUpdateBucket: (projectId: string, bucketId: string) => Promise<unknown>;
  onDeleteProject: (projectId: string) => Promise<unknown>;
  onDispatchJob: (jobType: JobType, targetId?: string, params?: Record<string, unknown>, deviceId?: string) => void;
  onOpenEnvDrawer: (project: Project) => void;
}

export function ProjectsView({
  projects,
  buckets,
  devices,
  fsList,
  fsPick,
  onBrowseFs,
  onPickFs,
  onClearFsPick,
  onAddProject,
  onUpdateBucket,
  onDeleteProject,
  onDispatchJob,
  onOpenEnvDrawer,
}: ProjectsViewProps) {
  const [query, setQuery] = useState('');
  const [showAdd, setShowAdd] = useState(false);
  const [localPath, setLocalPath] = useState('');
  const [vmPath, setVmPath] = useState('');
  const [projectName, setProjectName] = useState('');
  const [projectType, setProjectType] = useState<'git' | 'folder'>('git');
  const [selectedBucketId, setSelectedBucketId] = useState('');
  const [detectedEnvFiles, setDetectedEnvFiles] = useState<string[]>([]);
  const [selectedQueue, setSelectedQueue] = useState<FsEntry[]>([]);
  const [browseDeviceId, setBrowseDeviceId] = useState('');
  const [browsingLocalOnly, setBrowsingLocalOnly] = useState(false);
  const [pickingBusy, setPickingBusy] = useState(false);
  const [addingBulk, setAddingBulk] = useState(false);
  const [error, setError] = useState('');

  const onlineDevices = useMemo(
    () => devices.filter((d) => d.status !== 'offline'),
    [devices]
  );
  const clientAgent =
    onlineDevices.find((d) => d.role === 'client') ??
    onlineDevices.find((d) => d.role !== 'vm');
  const activeBrowseDevice =
    onlineDevices.find((d) => d.id === browseDeviceId) ??
    clientAgent ??
    onlineDevices[0];
  const isBrowsingVm = activeBrowseDevice?.role === 'vm';

  useEffect(() => {
    if (!fsPick) return;
    setPickingBusy(false);
    if (fsPick.error) {
      setError(fsPick.error);
      onClearFsPick();
      return;
    }
    if (fsPick.entries.length > 0) {
      if (vmPath.trim() || browsingLocalOnly) {
        const first = fsPick.entries[0];
        if (first) setLocalPath(first.path);
      } else {
        setSelectedQueue((prev) => {
          const existing = new Set(prev.map((e) => e.path));
          const merged = [...prev];
          for (const ent of fsPick.entries) {
            if (!existing.has(ent.path)) merged.push(ent);
          }
          return merged;
        });
      }
    }
    onClearFsPick();
  }, [fsPick, onClearFsPick, vmPath, browsingLocalOnly]);

  const filtered = useMemo(() => {
    const q = query.trim().toLowerCase();
    if (!q) return projects;
    return projects.filter(
      (p) => p.name.toLowerCase().includes(q) || p.localPath.toLowerCase().includes(q)
    );
  }, [projects, query]);

  const handleAdd = async (e: React.FormEvent) => {
    e.preventDefault();
    setError('');
    try {
      await onAddProject({
        localPath: localPath.trim(),
        vmPath: vmPath.trim() || undefined,
        name: projectName.trim() || undefined,
        type: projectType,
        bucketId: selectedBucketId || undefined,
        envFiles: detectedEnvFiles.length > 0 ? detectedEnvFiles : undefined,
      });
      if (detectedEnvFiles.length > 0) {
        onDispatchJob('env_push');
      }
      setLocalPath('');
      setVmPath('');
      setProjectName('');
      setDetectedEnvFiles([]);
      setBrowsingLocalOnly(false);
      setShowAdd(false);
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    }
  };

  const handleConfirmQueue = async () => {
    if (selectedQueue.length === 0) return;
    setError('');
    setAddingBulk(true);
    try {
      let hasAnyEnv = false;
      for (const item of selectedQueue) {
        await onAddProject({
          localPath: item.path,
          name: item.name,
          type: item.isGit ? 'git' : 'folder',
          bucketId: selectedBucketId || undefined,
          envFiles: item.envFiles && item.envFiles.length > 0 ? item.envFiles : undefined,
        });
        if (item.envFiles && item.envFiles.length > 0) hasAnyEnv = true;
      }
      if (hasAnyEnv) {
        onDispatchJob('env_push');
      }
      setSelectedQueue([]);
      setShowAdd(false);
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    } finally {
      setAddingBulk(false);
    }
  };

  const toggleQueueItem = (ent: FsEntry) => {
    setSelectedQueue((prev) =>
      prev.some((x) => x.path === ent.path) ? prev.filter((x) => x.path !== ent.path) : [...prev, ent]
    );
  };

  return (
    <div className="space-y-4">
      <div className="flex flex-col sm:flex-row sm:items-center justify-between gap-2">
        <input
          type="text"
          value={query}
          onChange={(e) => setQuery(e.target.value)}
          placeholder="Filter projects by name or path..."
          className="px-3.5 py-2 text-sm rounded border w-full sm:w-80 font-mono"
          style={{
            backgroundColor: 'var(--bg-surface)',
            borderColor: 'var(--border-subtle)',
            color: 'var(--text-primary)',
          }}
        />
        <button
          type="button"
          onClick={() => {
            const nextOpen = !showAdd;
            setShowAdd(nextOpen);
            if (nextOpen && activeBrowseDevice) {
              setBrowseDeviceId(activeBrowseDevice.id);
              onBrowseFs(activeBrowseDevice.id, '~');
            }
          }}
          className="px-3.5 py-2 text-sm font-medium rounded shrink-0"
          style={{ backgroundColor: 'var(--cta-bg)', color: 'var(--cta-text)' }}
        >
          + Add Folder
        </button>
      </div>

      {showAdd && (
        <form
          onSubmit={handleAdd}
          className="p-5 rounded border space-y-3"
          style={{ backgroundColor: 'var(--bg-surface)', borderColor: 'var(--border-active)' }}
        >
          <div className="flex flex-wrap items-center justify-between gap-2">
            <h3 className="text-sm font-mono font-semibold uppercase">Add Project / Folder</h3>
            <div className="flex flex-wrap items-center gap-2">
              {onlineDevices.length > 0 && (
                <select
                  aria-label="Browse device"
                  value={activeBrowseDevice?.id ?? ''}
                  onChange={(e) => {
                    const nextId = e.target.value;
                    setBrowseDeviceId(nextId);
                    setBrowsingLocalOnly(false);
                    onBrowseFs(nextId, '~');
                  }}
                  className="px-2.5 py-1.5 text-xs font-mono rounded border"
                  style={{
                    backgroundColor: 'var(--bg-canvas)',
                    borderColor: 'var(--border-subtle)',
                    color: 'var(--text-primary)',
                  }}
                >
                  {onlineDevices.map((d) => (
                    <option key={d.id} value={d.id}>
                      {d.name} ({d.role === 'vm' ? 'VM' : 'Client'})
                    </option>
                  ))}
                </select>
              )}
              {clientAgent && (
                <button
                  type="button"
                  disabled={pickingBusy}
                  onClick={() => {
                    setError('');
                    setPickingBusy(true);
                    onPickFs(clientAgent.id);
                  }}
                  className="px-3 py-1.5 text-xs font-mono rounded border disabled:opacity-50"
                  style={{
                    backgroundColor: 'var(--btn-sec-bg)',
                    borderColor: 'var(--btn-sec-border)',
                    color: 'var(--btn-sec-text)',
                  }}
                >
                  {pickingBusy ? 'Opening OS Picker...' : 'Open OS Folder Picker'}
                </button>
              )}
              <button
                type="button"
                onClick={() => setShowAdd(false)}
                className="text-sm font-mono"
                style={{ color: 'var(--text-secondary)' }}
              >
                Close
              </button>
            </div>
          </div>

          {error && (
            <div className="p-2 text-sm font-mono border rounded" style={{ borderColor: 'var(--border-strong)' }}>
              [!] {error}
            </div>
          )}

          <div className="grid grid-cols-1 sm:grid-cols-2 gap-3">
            <div>
              <div className="flex items-center justify-between gap-2 mb-1">
                <label className="block text-[11px] font-mono" style={{ color: 'var(--text-secondary)' }}>
                  Local Path (Client) *
                </label>
                {clientAgent && (isBrowsingVm || Boolean(vmPath.trim())) && (
                  <div className="flex items-center gap-1.5">
                    <button
                      type="button"
                      onClick={() => {
                        setBrowseDeviceId(clientAgent.id);
                        setBrowsingLocalOnly(true);
                        onBrowseFs(clientAgent.id, '~');
                      }}
                      className="text-[11px] font-mono underline"
                      style={{ color: 'var(--text-secondary)' }}
                    >
                      Browse Client
                    </button>
                    <button
                      type="button"
                      disabled={pickingBusy}
                      onClick={() => {
                        setError('');
                        setBrowsingLocalOnly(true);
                        setPickingBusy(true);
                        onPickFs(clientAgent.id);
                      }}
                      className="text-[11px] font-mono underline disabled:opacity-50"
                      style={{ color: 'var(--text-secondary)' }}
                    >
                      Pick Client Folder
                    </button>
                  </div>
                )}
              </div>
              <input
                required
                value={localPath}
                onChange={(e) => setLocalPath(e.target.value)}
                placeholder="/home/user/Projects/my-app"
                className="w-full px-3.5 py-2 text-sm font-mono rounded border"
                style={{
                  backgroundColor: 'var(--bg-canvas)',
                  borderColor: 'var(--border-subtle)',
                  color: 'var(--text-primary)',
                }}
              />
            </div>

            <div>
              <label className="block text-[11px] font-mono mb-1" style={{ color: 'var(--text-secondary)' }}>
                VM Path (optional)
              </label>
              <input
                value={vmPath}
                onChange={(e) => setVmPath(e.target.value)}
                placeholder="/home/ubuntu/projects/my-app (auto if empty)"
                className="w-full px-3.5 py-2 text-sm font-mono rounded border"
                style={{
                  backgroundColor: 'var(--bg-canvas)',
                  borderColor: 'var(--border-subtle)',
                  color: 'var(--text-primary)',
                }}
              />
            </div>

            <div>
              <label className="block text-[11px] font-mono mb-1" style={{ color: 'var(--text-secondary)' }}>
                Display Name (optional)
              </label>
              <input
                value={projectName}
                onChange={(e) => setProjectName(e.target.value)}
                placeholder="my-app"
                className="w-full px-3.5 py-2 text-sm font-mono rounded border"
                style={{
                  backgroundColor: 'var(--bg-canvas)',
                  borderColor: 'var(--border-subtle)',
                  color: 'var(--text-primary)',
                }}
              />
            </div>

            <div>
              <label className="block text-[11px] font-mono mb-1" style={{ color: 'var(--text-secondary)' }}>
                Type
              </label>
              <select
                value={projectType}
                onChange={(e) => setProjectType(e.target.value as 'git' | 'folder')}
                className="w-full px-3.5 py-2 text-sm font-mono rounded border"
                style={{
                  backgroundColor: 'var(--bg-canvas)',
                  borderColor: 'var(--border-subtle)',
                  color: 'var(--text-primary)',
                }}
              >
                <option value="git">GIT (Git-First)</option>
                <option value="folder">FOLDER (Restic B2/S3)</option>
              </select>
            </div>

            <div>
              <label className="block text-[11px] font-mono mb-1" style={{ color: 'var(--text-secondary)' }}>
                Storage Bucket (Auto-Overflow if empty)
              </label>
              <select
                value={selectedBucketId}
                onChange={(e) => setSelectedBucketId(e.target.value)}
                className="w-full px-3.5 py-2 text-sm font-mono rounded border"
                style={{
                  backgroundColor: 'var(--bg-canvas)',
                  borderColor: 'var(--border-subtle)',
                  color: 'var(--text-primary)',
                }}
              >
                <option value="">
                  {buckets.length === 0 ? 'None (GIT-only — Storage optional)' : 'Auto-Select (Overflow Policy)'}
                </option>
                {buckets.map((b) => (
                  <option key={b.id} value={b.id}>
                    {b.label} ({b.bucketName})
                  </option>
                ))}
              </select>
              {buckets.length === 0 && (
                <p className="mt-1 text-[11px] font-mono" style={{ color: 'var(--text-muted)' }}>
                  No storage bucket configured yet — GIT projects work without Backblaze/S3. Storage is only required for FOLDER backups or .gemini snapshots.
                </p>
              )}
            </div>
          </div>

          {selectedQueue.length > 0 && (
            <div
              className="p-3 rounded border space-y-2"
              style={{ backgroundColor: 'var(--bg-elevated)', borderColor: 'var(--border-active)' }}
            >
              <div className="flex items-center justify-between">
                <span className="text-xs font-mono font-semibold">
                  Selected Projects ({selectedQueue.length})
                </span>
                <div className="flex items-center gap-2">
                  <button
                    type="button"
                    onClick={() => setSelectedQueue([])}
                    className="text-xs font-mono underline"
                    style={{ color: 'var(--text-muted)' }}
                  >
                    Clear
                  </button>
                  <button
                    type="button"
                    disabled={addingBulk}
                    onClick={() => void handleConfirmQueue()}
                    className="px-3 py-1 text-xs font-medium rounded disabled:opacity-50"
                    style={{ backgroundColor: 'var(--cta-bg)', color: 'var(--cta-text)' }}
                  >
                    {addingBulk ? 'Adding...' : `Confirm & Add ${selectedQueue.length} Project${selectedQueue.length === 1 ? '' : 's'}`}
                  </button>
                </div>
              </div>
              <div className="divide-y max-h-40 overflow-y-auto" style={{ borderColor: 'var(--border-subtle)' }}>
                {selectedQueue.map((item) => (
                  <div key={item.path} className="py-1.5 flex items-center justify-between gap-2 text-xs font-mono">
                    <div className="min-w-0 truncate">
                      <span className="font-semibold">{item.name}</span>{' '}
                      <span style={{ color: 'var(--text-muted)' }}>({item.isGit ? 'GIT' : 'FOLDER'})</span>
                      {item.envFiles && item.envFiles.length > 0 && (
                        <span className="ml-2 px-1.5 py-0.5 rounded border" style={{ borderColor: 'var(--border-subtle)', color: 'var(--text-secondary)' }}>
                          {item.envFiles.join(', ')}
                        </span>
                      )}
                      <div className="text-[10px] truncate" style={{ color: 'var(--text-muted)' }}>{item.path}</div>
                    </div>
                    <button
                      type="button"
                      onClick={() => toggleQueueItem(item)}
                      className="px-2 py-0.5 border rounded shrink-0"
                      style={{ borderColor: 'var(--border-subtle)', color: 'var(--text-muted)' }}
                    >
                      ×
                    </button>
                  </div>
                ))}
              </div>
            </div>
          )}

          {activeBrowseDevice && fsList && (
            <div className="space-y-1.5">
              <div className="flex items-center justify-between text-[11px] font-mono" style={{ color: 'var(--text-muted)' }}>
                <span>
                  Browse {activeBrowseDevice.name} ({isBrowsingVm ? 'VM' : 'Client'}): {fsList.path}{' '}
                  {isBrowsingVm
                    ? '(click to set VM Path, double-click to enter)'
                    : browsingLocalOnly
                      ? '(click to set Local Path on Client, double-click to enter)'
                      : '(check to multi-select, double-click to enter)'}
                </span>
                <button
                  type="button"
                  onClick={() => {
                    const parent = fsList.path.split('/').slice(0, -1).join('/') || '/';
                    onBrowseFs(activeBrowseDevice.id, parent);
                  }}
                  className="underline"
                >
                  Up
                </button>
              </div>
              <div
                className="max-h-40 overflow-y-auto border rounded divide-y"
                style={{ borderColor: 'var(--border-subtle)', backgroundColor: 'var(--bg-canvas)' }}
              >
                {fsList.entries.map((ent) => {
                  const checked = selectedQueue.some((x) => x.path === ent.path);
                  return (
                    <div
                      key={ent.path}
                      className="px-3 py-1.5 flex items-center justify-between text-sm font-mono hover:opacity-80 cursor-pointer gap-2"
                      onClick={() => {
                        if (isBrowsingVm) {
                          setVmPath(ent.path);
                          setProjectName(ent.name);
                          setProjectType(ent.isGit ? 'git' : 'folder');
                          setDetectedEnvFiles(ent.envFiles ?? []);
                        } else if (browsingLocalOnly) {
                          setLocalPath(ent.path);
                        } else {
                          setLocalPath(ent.path);
                          setProjectName(ent.name);
                          setProjectType(ent.isGit ? 'git' : 'folder');
                          setDetectedEnvFiles(ent.envFiles ?? []);
                        }
                      }}
                      onDoubleClick={() => onBrowseFs(activeBrowseDevice.id, ent.path)}
                    >
                      <div className="flex items-center gap-2 min-w-0">
                        {!isBrowsingVm && !browsingLocalOnly && (
                          <input
                            type="checkbox"
                            checked={checked}
                            onChange={(e) => {
                              e.stopPropagation();
                              toggleQueueItem(ent);
                            }}
                            onClick={(e) => e.stopPropagation()}
                          />
                        )}
                        <span className="truncate">{ent.name}/</span>
                      </div>
                      <div className="flex items-center gap-2 shrink-0 text-xs">
                        {ent.envFiles && ent.envFiles.length > 0 && (
                          <span style={{ color: 'var(--text-secondary)' }}>[{ent.envFiles.join(', ')}]</span>
                        )}
                        <span style={{ color: 'var(--text-muted)' }}>{ent.isGit ? '[GIT]' : '[DIR]'}</span>
                        <button
                          type="button"
                          onClick={(e) => {
                            e.stopPropagation();
                            onBrowseFs(activeBrowseDevice.id, ent.path);
                          }}
                          className="px-2 py-0.5 text-[11px] font-mono rounded border"
                          style={{
                            backgroundColor: 'var(--btn-sec-bg)',
                            borderColor: 'var(--border-subtle)',
                            color: 'var(--text-primary)',
                          }}
                        >
                          Open →
                        </button>
                      </div>
                    </div>
                  );
                })}
              </div>
            </div>
          )}

          <div className="flex justify-end gap-2">
            <button
              type="submit"
              className="px-3.5 py-2 text-sm font-medium rounded"
              style={{ backgroundColor: 'var(--cta-bg)', color: 'var(--cta-text)' }}
            >
              Save Project
            </button>
          </div>
        </form>
      )}

      {/* Projects Table */}
      <div
        className="rounded border overflow-hidden"
        style={{ backgroundColor: 'var(--bg-surface)', borderColor: 'var(--border-subtle)' }}
      >
        {filtered.length === 0 ? (
          <div className="p-6 text-center text-sm" style={{ color: 'var(--text-muted)' }}>
            No projects configured. Click <span className="font-mono">+ Add Folder</span> to register a repo or directory.
          </div>
        ) : (
          <div className="divide-y" style={{ borderColor: 'var(--border-subtle)' }}>
            {filtered.map((p) => {
              const modified = p.syncStatus === 'modified' || p.syncStatus === 'env_outdated';
              return (
                <div
                  key={p.id}
                  className="p-3 flex flex-col md:flex-row md:items-center justify-between gap-3"
                >
                  <div className="min-w-0 space-y-0.5">
                    <div className="flex items-center gap-2 min-w-0">
                      <span className="text-sm font-semibold truncate">{p.name}</span>
                      <span
                        className="px-1.5 py-0.5 text-[10px] font-mono border rounded shrink-0"
                        style={{ borderColor: 'var(--border-subtle)', color: 'var(--text-secondary)' }}
                      >
                        {p.type.toUpperCase()}
                      </span>
                      <span
                        className={`px-1.5 py-0.5 text-[10px] font-mono rounded shrink-0 ${modified ? 'border border-dashed' : 'border'}`}
                        style={{
                          borderColor: modified ? 'var(--text-secondary)' : 'var(--border-subtle)',
                          color: 'var(--text-primary)',
                        }}
                      >
                        {p.syncStatus.toUpperCase().replace('_', ' ')}
                      </span>
                    </div>
                    <div
                      className="text-[11px] font-mono truncate"
                      style={{ color: 'var(--text-muted)' }}
                      title={p.localPath}
                    >
                      {p.localPath}
                    </div>
                  </div>

                  <div className="flex flex-wrap items-center gap-2 shrink-0">
                    <select
                      value={p.bucketId}
                      onChange={(e) => void onUpdateBucket(p.id, e.target.value)}
                      className="px-2.5 py-1.5 text-[11px] font-mono rounded border"
                      style={{
                        backgroundColor: 'var(--bg-elevated)',
                        borderColor: 'var(--border-subtle)',
                        color: 'var(--text-secondary)',
                      }}
                    >
                      {buckets.map((b) => (
                        <option key={b.id} value={b.id}>
                          {b.label}
                        </option>
                      ))}
                    </select>

                    <button
                      type="button"
                      onClick={() => {
                        const client = devices.find((d) => d.role === 'client' && d.status !== 'offline');
                        onDispatchJob('push', p.id, undefined, client?.id);
                      }}
                      className="px-3 py-1.5 text-sm font-mono rounded border"
                      style={{
                        backgroundColor: 'var(--btn-sec-bg)',
                        borderColor: 'var(--btn-sec-border)',
                        color: 'var(--btn-sec-text)',
                      }}
                      title="Push project from Client to Server"
                    >
                      Push
                    </button>

                    <button
                      type="button"
                      onClick={() => onOpenEnvDrawer(p)}
                      className="px-3 py-1.5 text-sm font-mono rounded border"
                      style={{
                        backgroundColor: 'var(--btn-sec-bg)',
                        borderColor: 'var(--btn-sec-border)',
                        color: 'var(--btn-sec-text)',
                      }}
                    >
                      Env Vault
                    </button>

                    <button
                      type="button"
                      onClick={() => {
                        if (window.confirm(`Remove project '${p.name}'?`)) {
                          void onDeleteProject(p.id);
                        }
                      }}
                      className="px-2.5 py-1.5 text-sm font-mono rounded border"
                      style={{
                        borderColor: 'var(--border-subtle)',
                        color: 'var(--text-muted)',
                      }}
                    >
                      ×
                    </button>
                  </div>
                </div>
              );
            })}
          </div>
        )}
      </div>
    </div>
  );
}
