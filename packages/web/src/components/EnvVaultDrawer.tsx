import React, { useEffect, useState } from 'react';
import {
  decryptString,
  EncryptedEnvelope,
  encryptString,
  EnvFileBlobMetadata,
  Project,
  sha256Hex,
} from '@remote-agy/core';

interface EnvVaultDrawerProps {
  project: Project | null;
  onClose: () => void;
  getEnvBlobs: (projectId: string) => Promise<{ blobs: EnvFileBlobMetadata[] }>;
  putEnvBlob: (projectId: string, blob: Omit<EnvFileBlobMetadata, 'projectId'>) => Promise<unknown>;
  onSyncEnv: (projectId: string) => void;
}

export function EnvVaultDrawer({
  project,
  onClose,
  getEnvBlobs,
  putEnvBlob,
  onSyncEnv,
}: EnvVaultDrawerProps) {
  const [masterKey, setMasterKey] = useState(() => sessionStorage.getItem('ragy_vault_key') || '');
  const [blobs, setBlobs] = useState<EnvFileBlobMetadata[]>([]);
  const [selectedFile, setSelectedFile] = useState('.env');
  const [vaultPlaintext, setVaultPlaintext] = useState('');
  const [editorText, setEditorText] = useState('');
  const [masked, setMasked] = useState(true);
  const [status, setStatus] = useState('');

  useEffect(() => {
    if (!project) return;
    setStatus('');
    void getEnvBlobs(project.id)
      .then((res) => {
        setBlobs(res.blobs);
        if (res.blobs[0]) {
          setSelectedFile(res.blobs[0].filename);
        } else {
          setSelectedFile(project.envFiles[0] || '.env');
        }
      })
      .catch((err) => setStatus(err instanceof Error ? err.message : String(err)));
  }, [project, getEnvBlobs]);

  useEffect(() => {
    if (!project || !masterKey) {
      setVaultPlaintext('');
      setEditorText('');
      return;
    }
    const blob = blobs.find((b) => b.filename === selectedFile);
    if (!blob) {
      setVaultPlaintext('');
      setEditorText('');
      return;
    }
    void decryptString(JSON.parse(blob.ciphertext) as EncryptedEnvelope, masterKey)
      .then((plain) => {
        setVaultPlaintext(plain);
        setEditorText(plain);
        setStatus('');
      })
      .catch(() => {
        setStatus('Unable to decrypt with current Vault Master Key.');
      });
  }, [project, blobs, selectedFile, masterKey]);

  if (!project) return null;

  const handleSaveAndSync = async () => {
    if (!masterKey) {
      setStatus('Enter your Vault Master Key first.');
      return;
    }
    sessionStorage.setItem('ragy_vault_key', masterKey);
    const sha256 = await sha256Hex(editorText);
    const env = await encryptString(editorText, masterKey);
    await putEnvBlob(project.id, {
      filename: selectedFile,
      sha256,
      updatedAt: new Date().toISOString(),
      updatedByDeviceId: 'web-ui',
      ciphertext: JSON.stringify(env),
    });
    setVaultPlaintext(editorText);
    setStatus('Encrypted & saved to Vault.');
    onSyncEnv(project.id);
  };

  const renderMasked = (raw: string) =>
    raw
      .split('\n')
      .map((line) => {
        const idx = line.indexOf('=');
        if (idx <= 0 || line.trim().startsWith('#')) return line;
        return `${line.slice(0, idx + 1)}••••••••`;
      })
      .join('\n');

  const fileChoices = Array.from(new Set(['.env', '.env.local', ...project.envFiles, ...blobs.map((b) => b.filename)]));

  return (
    <div className="fixed inset-0 z-50 flex justify-end" style={{ backgroundColor: 'rgba(0,0,0,0.72)' }}>
      <div
        className="w-full max-w-2xl h-full border-l flex flex-col"
        style={{ backgroundColor: 'var(--bg-canvas)', borderColor: 'var(--border-strong)' }}
      >
        <div
          className="px-4 py-3 border-b flex items-center justify-between"
          style={{ backgroundColor: 'var(--bg-surface)', borderColor: 'var(--border-subtle)' }}
        >
          <div className="min-w-0">
            <div className="text-sm font-mono font-semibold truncate">
              ENV VAULT — {project.name}
            </div>
            <div className="text-[11px] font-mono truncate" style={{ color: 'var(--text-muted)' }}>
              End-to-end AES-256-GCM encrypted in browser
            </div>
          </div>
          <button
            type="button"
            onClick={onClose}
            className="px-3 py-1.5 text-sm font-mono rounded border"
            style={{ borderColor: 'var(--border-subtle)', color: 'var(--text-secondary)' }}
          >
            Close
          </button>
        </div>

        <div className="p-4 space-y-4 overflow-y-auto flex-1">
          <div className="grid grid-cols-1 sm:grid-cols-2 gap-3">
            <div>
              <label className="block text-[11px] font-mono mb-1" style={{ color: 'var(--text-secondary)' }}>
                Vault Master Key
              </label>
              <input
                type="password"
                value={masterKey}
                onChange={(e) => {
                  setMasterKey(e.target.value);
                  sessionStorage.setItem('ragy_vault_key', e.target.value);
                }}
                placeholder="Enter passphrase to decrypt"
                className="w-full px-3.5 py-2 text-sm font-mono rounded border"
                style={{
                  backgroundColor: 'var(--bg-surface)',
                  borderColor: 'var(--border-subtle)',
                  color: 'var(--text-primary)',
                }}
              />
            </div>

            <div>
              <label className="block text-[11px] font-mono mb-1" style={{ color: 'var(--text-secondary)' }}>
                Env File
              </label>
              <select
                value={selectedFile}
                onChange={(e) => setSelectedFile(e.target.value)}
                className="w-full px-3.5 py-2 text-sm font-mono rounded border"
                style={{
                  backgroundColor: 'var(--bg-surface)',
                  borderColor: 'var(--border-subtle)',
                  color: 'var(--text-primary)',
                }}
              >
                {fileChoices.map((fn) => (
                  <option key={fn} value={fn}>
                    {fn}
                  </option>
                ))}
              </select>
            </div>
          </div>

          <div className="flex items-center justify-between">
            <button
              type="button"
              onClick={() => setMasked((m) => !m)}
              className="px-3 py-1.5 text-sm font-mono rounded border"
              style={{
                backgroundColor: 'var(--btn-sec-bg)',
                borderColor: 'var(--btn-sec-border)',
                color: 'var(--btn-sec-text)',
              }}
            >
              {masked ? 'Unmask Values' : 'Mask Values'}
            </button>
            {status && <span className="text-sm font-mono">{status}</span>}
          </div>

          <div className="grid grid-cols-1 sm:grid-cols-2 gap-3">
            <div>
              <div className="text-[11px] font-mono mb-1" style={{ color: 'var(--text-muted)' }}>
                Vault Stored ({selectedFile})
              </div>
              <pre
                className="p-4 rounded border font-mono text-sm h-72 overflow-auto whitespace-pre-wrap"
                style={{
                  backgroundColor: 'var(--bg-surface)',
                  borderColor: 'var(--border-subtle)',
                  color: 'var(--text-secondary)',
                }}
              >
                {masked ? renderMasked(vaultPlaintext) : vaultPlaintext || '(empty)'}
              </pre>
            </div>

            <div>
              <div className="text-[11px] font-mono mb-1" style={{ color: 'var(--text-muted)' }}>
                Editor (Client / Target)
              </div>
              {masked ? (
                <pre
                  className="p-4 rounded border font-mono text-sm h-72 overflow-auto whitespace-pre-wrap cursor-pointer"
                  style={{
                    backgroundColor: 'var(--bg-surface)',
                    borderColor: 'var(--border-subtle)',
                    color: 'var(--text-primary)',
                  }}
                  onClick={() => setMasked(false)}
                  title="Click Unmask Values to edit"
                >
                  {renderMasked(editorText) || '(click Unmask Values to edit)'}
                </pre>
              ) : (
                <textarea
                  value={editorText}
                  onChange={(e) => setEditorText(e.target.value)}
                  spellCheck={false}
                  className="w-full p-4 rounded border font-mono text-sm h-72 resize-none"
                  style={{
                    backgroundColor: 'var(--bg-surface)',
                    borderColor: 'var(--border-active)',
                    color: 'var(--text-primary)',
                  }}
                />
              )}
            </div>
          </div>
        </div>

        <div
          className="px-4 py-3 border-t flex items-center justify-end gap-2"
          style={{ backgroundColor: 'var(--bg-surface)', borderColor: 'var(--border-subtle)' }}
        >
          <button
            type="button"
            onClick={onClose}
            className="px-3.5 py-2 text-sm rounded border"
            style={{
              backgroundColor: 'var(--btn-sec-bg)',
              borderColor: 'var(--btn-sec-border)',
              color: 'var(--btn-sec-text)',
            }}
          >
            Cancel
          </button>
          <button
            type="button"
            onClick={() => void handleSaveAndSync()}
            className="px-3.5 py-2 text-sm font-medium rounded"
            style={{ backgroundColor: 'var(--cta-bg)', color: 'var(--cta-text)' }}
          >
            Save & Sync
          </button>
        </div>
      </div>
    </div>
  );
}
