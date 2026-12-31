import React, { useEffect, useState } from 'react';
import type { Device, TelegramBotConfigPublic, TelegramContentItem } from '@remote-agy/core';
import { StatusDot } from './MonochromeIcons.js';

interface TelegramViewProps {
  config: TelegramBotConfigPublic | null;
  items: TelegramContentItem[];
  devices: Device[];
  onSaveConfig: (payload: {
    botToken?: string;
    enabled?: boolean;
    folderName?: string;
    targetDeviceId?: string | null;
  }) => Promise<unknown>;
  onDisconnectBot: () => Promise<unknown>;
  onAddAllowedId: (id: string, label?: string) => Promise<unknown>;
  onRemoveAllowedId: (id: string) => Promise<unknown>;
  onRetryItem: (id: string) => Promise<unknown>;
  onDeleteItem: (id: string) => Promise<unknown>;
  onClearItems: () => Promise<unknown>;
}

function formatBytes(bytes?: number): string {
  if (!bytes || bytes <= 0) return '';
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`;
  return `${(bytes / (1024 * 1024)).toFixed(2)} MB`;
}

export function TelegramView({
  config,
  items,
  devices,
  onSaveConfig,
  onDisconnectBot,
  onAddAllowedId,
  onRemoveAllowedId,
  onRetryItem,
  onDeleteItem,
  onClearItems,
}: TelegramViewProps) {
  const [botToken, setBotToken] = useState('');
  const [folderName, setFolderName] = useState(config?.folderName ?? 'TelContent');
  const [targetDeviceId, setTargetDeviceId] = useState<string>(config?.targetDeviceId ?? '');
  const [enabled, setEnabled] = useState<boolean>(config?.enabled ?? true);
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState('');
  const [notice, setNotice] = useState('');

  const [newId, setNewId] = useState('');
  const [newLabel, setNewLabel] = useState('');
  const [addingId, setAddingId] = useState(false);

  useEffect(() => {
    if (config) {
      setFolderName(config.folderName || 'TelContent');
      setTargetDeviceId(config.targetDeviceId ?? '');
      setEnabled(config.enabled);
    }
  }, [config]);

  const handleSave = async (e: React.FormEvent) => {
    e.preventDefault();
    setError('');
    setNotice('');
    setSaving(true);
    try {
      await onSaveConfig({
        botToken: botToken.trim() || undefined,
        enabled,
        folderName: folderName.trim() || 'TelContent',
        targetDeviceId: targetDeviceId ? targetDeviceId : null,
      });
      setBotToken('');
      setNotice('Telegram bot settings saved and webhook registered.');
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    } finally {
      setSaving(false);
    }
  };

  const handleToggleEnabled = async () => {
    setError('');
    setNotice('');
    try {
      await onSaveConfig({ enabled: !enabled });
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    }
  };

  const handleDisconnect = async () => {
    setError('');
    setNotice('');
    try {
      await onDisconnectBot();
      setNotice('Telegram bot disconnected.');
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    }
  };

  const handleAddId = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!newId.trim()) return;
    setError('');
    setAddingId(true);
    try {
      await onAddAllowedId(newId.trim(), newLabel.trim() || undefined);
      setNewId('');
      setNewLabel('');
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    } finally {
      setAddingId(false);
    }
  };

  const allowedIds = config?.allowedIds ?? [];
  const onlineVm = devices.find((d) => d.role === 'vm' && d.status !== 'offline');

  return (
    <div className="space-y-6 max-w-6xl">
      <div>
        <h2 className="text-lg font-semibold">Telegram Bot & TelContent</h2>
        <p className="text-xs mt-1" style={{ color: 'var(--text-secondary)' }}>
          Connect a Telegram bot to forward messages and files from approved Telegram IDs directly into{' '}
          <code className="font-mono">~/{folderName || 'TelContent'}</code> next to <code className="font-mono">~/Projects</code> on your server.
        </p>
      </div>

      {error && (
        <div
          className="px-4 py-2.5 rounded border text-xs font-mono"
          style={{ borderColor: 'var(--border-active)', backgroundColor: 'var(--bg-elevated)', color: 'var(--text-primary)' }}
        >
          {error}
        </div>
      )}

      {notice && (
        <div
          className="px-4 py-2.5 rounded border text-xs font-mono"
          style={{ borderColor: 'var(--border-subtle)', backgroundColor: 'var(--bg-elevated)', color: 'var(--text-secondary)' }}
        >
          {notice}
        </div>
      )}

      {/* Bot Configuration */}
      <section
        className="rounded border p-5 space-y-4"
        style={{ backgroundColor: 'var(--bg-surface)', borderColor: 'var(--border-subtle)' }}
      >
        <div className="flex flex-wrap items-center justify-between gap-3">
          <div className="flex items-center gap-2.5">
            <StatusDot state={config?.configured && enabled ? 'online' : 'offline'} />
            <div>
              <div className="text-sm font-medium">
                {config?.configured
                  ? `Connected: ${config.botName ?? 'Bot'}${config.botUsername ? ` (@${config.botUsername})` : ''}`
                  : 'Bot Not Configured'}
              </div>
              <div className="text-xs font-mono" style={{ color: 'var(--text-secondary)' }}>
                {config?.configured
                  ? enabled
                    ? 'Active — receiving updates via webhook'
                    : 'Paused — incoming updates ignored'
                  : 'Create a bot via @BotFather and paste its token below'}
              </div>
            </div>
          </div>

          {config?.configured && (
            <div className="flex items-center gap-2">
              <button
                type="button"
                onClick={() => void handleToggleEnabled()}
                className="px-3 py-1.5 text-xs rounded border"
                style={{ borderColor: 'var(--border-subtle)', backgroundColor: 'var(--bg-elevated)' }}
              >
                {enabled ? 'Pause Bot' : 'Enable Bot'}
              </button>
              <button
                type="button"
                onClick={() => void handleDisconnect()}
                className="px-3 py-1.5 text-xs rounded border"
                style={{ borderColor: 'var(--border-subtle)', color: 'var(--text-secondary)' }}
              >
                Disconnect
              </button>
            </div>
          )}
        </div>

        <form onSubmit={(e) => void handleSave(e)} className="grid grid-cols-1 md:grid-cols-3 gap-3 pt-2">
          <div>
            <label className="block text-xs mb-1" style={{ color: 'var(--text-secondary)' }}>
              Bot Token {config?.configured ? '(leave blank to keep current)' : '(from @BotFather)'}
            </label>
            <input
              type="password"
              value={botToken}
              onChange={(e) => setBotToken(e.target.value)}
              placeholder={config?.configured ? '••••••••••••••••' : '123456789:ABCdef...'}
              className="w-full px-3 py-2 text-xs font-mono rounded border bg-transparent"
              style={{ borderColor: 'var(--border-subtle)' }}
            />
          </div>

          <div>
            <label className="block text-xs mb-1" style={{ color: 'var(--text-secondary)' }}>
              Server Folder Name (next to Projects)
            </label>
            <input
              type="text"
              value={folderName}
              onChange={(e) => setFolderName(e.target.value)}
              placeholder="TelContent"
              className="w-full px-3 py-2 text-xs font-mono rounded border bg-transparent"
              style={{ borderColor: 'var(--border-subtle)' }}
            />
          </div>

          <div>
            <label className="block text-xs mb-1" style={{ color: 'var(--text-secondary)' }}>
              Target Server / Device
            </label>
            <select
              value={targetDeviceId}
              onChange={(e) => setTargetDeviceId(e.target.value)}
              className="w-full px-3 py-2 text-xs rounded border"
              style={{ borderColor: 'var(--border-subtle)', backgroundColor: 'var(--bg-elevated)', color: 'var(--text-primary)' }}
            >
              <option value="">
                Auto (Online VM{onlineVm ? `: ${onlineVm.vmSlug ?? onlineVm.name}` : ' — currently offline'})
              </option>
              {devices.map((d) => (
                <option key={d.id} value={d.id}>
                  {d.name} ({d.role} • {d.status})
                </option>
              ))}
            </select>
          </div>

          <div className="md:col-span-3 flex items-center justify-between pt-1">
            <span className="text-[11px] font-mono truncate max-w-xl" style={{ color: 'var(--text-secondary)' }}>
              {config?.webhookUrl ? `Webhook: ${config.webhookUrl}` : 'Webhook will be registered automatically on save.'}
            </span>
            <button
              type="submit"
              disabled={saving}
              className="px-4 py-2 text-xs font-medium rounded border"
              style={{ borderColor: 'var(--border-active)', backgroundColor: 'var(--bg-elevated)' }}
            >
              {saving ? 'Saving...' : config?.configured ? 'Save Settings' : 'Connect Bot'}
            </button>
          </div>
        </form>
      </section>

      {/* Allowed Telegram IDs */}
      <section
        className="rounded border p-5 space-y-4"
        style={{ backgroundColor: 'var(--bg-surface)', borderColor: 'var(--border-subtle)' }}
      >
        <div className="flex flex-wrap items-center justify-between gap-2">
          <div>
            <h3 className="text-sm font-medium">Allowed Telegram IDs ({allowedIds.length})</h3>
            <p className="text-xs mt-0.5" style={{ color: 'var(--text-secondary)' }}>
              Only these numeric user or chat IDs can send content to the server. Tip: send <code className="font-mono">/id</code> to your bot to view your ID.
            </p>
          </div>
        </div>

        <form onSubmit={(e) => void handleAddId(e)} className="flex flex-wrap gap-2">
          <input
            type="text"
            value={newId}
            onChange={(e) => setNewId(e.target.value)}
            placeholder="Telegram ID (e.g. 123456789)"
            className="px-3 py-2 text-xs font-mono rounded border bg-transparent min-w-[200px]"
            style={{ borderColor: 'var(--border-subtle)' }}
          />
          <input
            type="text"
            value={newLabel}
            onChange={(e) => setNewLabel(e.target.value)}
            placeholder="Label (optional, e.g. Soheil)"
            className="px-3 py-2 text-xs rounded border bg-transparent min-w-[180px]"
            style={{ borderColor: 'var(--border-subtle)' }}
          />
          <button
            type="submit"
            disabled={addingId || !newId.trim()}
            className="px-4 py-2 text-xs font-medium rounded border"
            style={{ borderColor: 'var(--border-active)', backgroundColor: 'var(--bg-elevated)' }}
          >
            {addingId ? 'Adding...' : 'Add ID'}
          </button>
        </form>

        {allowedIds.length === 0 ? (
          <div className="text-xs py-3 font-mono" style={{ color: 'var(--text-secondary)' }}>
            No allowed IDs yet. All incoming messages are blocked until you add at least one ID.
          </div>
        ) : (
          <div className="divide-y" style={{ borderColor: 'var(--border-subtle)' }}>
            {allowedIds.map((entry) => (
              <div key={entry.id} className="py-2.5 flex items-center justify-between gap-3 text-xs">
                <div className="flex items-center gap-3 min-w-0">
                  <span className="font-mono font-medium">{entry.id}</span>
                  {entry.label && (
                    <span
                      className="px-2 py-0.5 rounded border text-[11px]"
                      style={{ borderColor: 'var(--border-subtle)', color: 'var(--text-secondary)' }}
                    >
                      {entry.label}
                    </span>
                  )}
                </div>
                <button
                  type="button"
                  onClick={() => void onRemoveAllowedId(entry.id)}
                  className="px-2.5 py-1 rounded border text-[11px]"
                  style={{ borderColor: 'var(--border-subtle)', color: 'var(--text-secondary)' }}
                >
                  Remove
                </button>
              </div>
            ))}
          </div>
        )}
      </section>

      {/* Received Content List */}
      <section
        className="rounded border p-5 space-y-4"
        style={{ backgroundColor: 'var(--bg-surface)', borderColor: 'var(--border-subtle)' }}
      >
        <div className="flex items-center justify-between gap-3">
          <div>
            <h3 className="text-sm font-medium">Received Content ({items.length})</h3>
            <p className="text-xs mt-0.5" style={{ color: 'var(--text-secondary)' }}>
              Messages and files forwarded from Telegram to <code className="font-mono">~/{folderName || 'TelContent'}</code>.
            </p>
          </div>
          {items.length > 0 && (
            <button
              type="button"
              onClick={() => void onClearItems()}
              className="px-3 py-1.5 text-xs rounded border"
              style={{ borderColor: 'var(--border-subtle)', color: 'var(--text-secondary)' }}
            >
              Clear List
            </button>
          )}
        </div>

        {items.length === 0 ? (
          <div className="text-xs py-6 text-center font-mono" style={{ color: 'var(--text-secondary)' }}>
            No Telegram content received yet.
          </div>
        ) : (
          <div className="space-y-2.5">
            {items.map((item) => (
              <div
                key={item.id}
                className="rounded border p-3.5 flex flex-col md:flex-row md:items-center justify-between gap-3"
                style={{ borderColor: 'var(--border-subtle)', backgroundColor: 'var(--bg-elevated)' }}
              >
                <div className="space-y-1 min-w-0 flex-1">
                  <div className="flex flex-wrap items-center gap-2 text-xs">
                    <span
                      className="px-1.5 py-0.5 rounded border font-mono text-[11px] uppercase"
                      style={{ borderColor: 'var(--border-subtle)' }}
                    >
                      {item.contentType}
                    </span>
                    <span className="font-medium">
                      {item.senderName ?? item.senderUsername ?? item.senderId}
                    </span>
                    <span className="font-mono text-[11px]" style={{ color: 'var(--text-secondary)' }}>
                      ID: {item.senderId}
                    </span>
                    <span className="font-mono text-[11px]" style={{ color: 'var(--text-secondary)' }}>
                      • {new Date(item.createdAt).toLocaleString()}
                    </span>
                    {item.subpath && (
                      <span
                        className="px-1.5 py-0.5 rounded border font-mono text-[11px]"
                        style={{ borderColor: 'var(--border-subtle)', color: 'var(--text-secondary)' }}
                      >
                        {item.folderName}/{item.subpath}
                      </span>
                    )}
                    {item.forwardedFrom && (
                      <span
                        className="px-1.5 py-0.5 rounded border font-mono text-[11px]"
                        style={{ borderColor: 'var(--border-subtle)', color: 'var(--text-secondary)' }}
                      >
                        Fwd: {item.forwardedFrom}
                      </span>
                    )}
                    {(item.replyToFile || item.replyToMessageId) && (
                      <span
                        className="px-1.5 py-0.5 rounded border font-mono text-[11px]"
                        style={{ borderColor: 'var(--border-subtle)', color: 'var(--text-secondary)' }}
                      >
                        Reply: {item.replyToFile ?? `msg-${item.replyToMessageId}`}
                      </span>
                    )}
                  </div>

                  {item.fileName && (
                    <div className="text-xs font-mono truncate">
                      {item.fileName} {item.fileSize ? `(${formatBytes(item.fileSize)})` : ''}
                    </div>
                  )}

                  {(item.text || item.caption) && (
                    <div className="text-xs break-words line-clamp-3" style={{ color: 'var(--text-secondary)' }}>
                      {item.text ?? item.caption}
                    </div>
                  )}

                  {item.savedPath && (
                    <div className="text-[11px] font-mono truncate" style={{ color: 'var(--text-secondary)' }}>
                      Saved: {item.savedPath}
                    </div>
                  )}

                  {item.error && (
                    <div className="text-[11px] font-mono break-words" style={{ color: 'var(--text-primary)' }}>
                      Error: {item.error}
                    </div>
                  )}
                </div>

                <div className="flex items-center gap-2 shrink-0">
                  <span
                    className="px-2 py-0.5 rounded border text-[11px] font-mono"
                    style={{ borderColor: 'var(--border-subtle)' }}
                  >
                    {item.status}
                  </span>
                  {(item.status === 'queued' || item.status === 'failed') && (
                    <button
                      type="button"
                      onClick={() => void onRetryItem(item.id)}
                      className="px-2.5 py-1 rounded border text-[11px]"
                      style={{ borderColor: 'var(--border-active)' }}
                    >
                      Send Now
                    </button>
                  )}
                  <button
                    type="button"
                    onClick={() => void onDeleteItem(item.id)}
                    className="px-2.5 py-1 rounded border text-[11px]"
                    style={{ borderColor: 'var(--border-subtle)', color: 'var(--text-secondary)' }}
                  >
                    Delete
                  </button>
                </div>
              </div>
            ))}
          </div>
        )}
      </section>
    </div>
  );
}
