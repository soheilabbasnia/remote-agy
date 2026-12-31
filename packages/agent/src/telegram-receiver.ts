import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import type { TelegramContentItem } from '@remote-agy/core';

export function sanitizeFolderName(folderName?: string): string {
  const cleaned = (folderName ?? 'TelContent').trim().replace(/[^a-zA-Z0-9._-]/g, '_');
  if (!cleaned || cleaned === '.' || cleaned === '..') return 'TelContent';
  return cleaned.slice(0, 64);
}

export function sanitizeSubpath(subpath?: string): string {
  if (!subpath) return '';
  const rawSegments = subpath.replace(/\\/g, '/').split('/');
  const safeSegments: string[] = [];
  for (const raw of rawSegments) {
    // Strip control chars and OS-forbidden path chars while preserving Unicode (e.g. Persian) & spaces
    const cleaned = raw
      .replace(/[\u0000-\u001f\u007f<>:"/\\|?*]/g, '')
      .trim();
    if (!cleaned || cleaned === '.' || cleaned === '..') continue;
    safeSegments.push(cleaned.slice(0, 100));
  }
  return safeSegments.join('/');
}

export function resolveTelContentDir(folderName?: string, homeDir = os.homedir()): string {
  return path.join(homeDir, sanitizeFolderName(folderName));
}

export function resolveTelTargetDir(
  folderName?: string,
  subpath?: string,
  homeDir = os.homedir()
): string {
  const root = path.resolve(resolveTelContentDir(folderName, homeDir));
  const safeSub = sanitizeSubpath(subpath);
  if (!safeSub) return root;
  const resolved = path.resolve(root, safeSub);
  if (resolved !== root && !resolved.startsWith(root + path.sep)) {
    return root;
  }
  return resolved;
}

export async function listTelSubdirs(
  folderName?: string,
  subpath?: string,
  homeDir = os.homedir()
): Promise<string[]> {
  const targetDir = resolveTelTargetDir(folderName, subpath, homeDir);
  await fs.mkdir(targetDir, { recursive: true });
  const entries = await fs.readdir(targetDir, { withFileTypes: true });
  return entries
    .filter((e) => e.isDirectory() && !e.name.startsWith('.'))
    .map((e) => e.name)
    .sort((a, b) => a.localeCompare(b));
}

export async function createTelSubdir(
  folderName?: string,
  subpath?: string,
  homeDir = os.homedir()
): Promise<string> {
  const safeSub = sanitizeSubpath(subpath);
  if (!safeSub) {
    throw new Error('Folder name is empty or invalid.');
  }
  const targetDir = resolveTelTargetDir(folderName, safeSub, homeDir);
  await fs.mkdir(targetDir, { recursive: true });
  return safeSub;
}

export function sanitizeFileName(fileName: string): string {
  const base = path
    .basename(fileName)
    .replace(/[\u0000-\u001f\u007f<>:"/\\|?*]/g, '_')
    .trim();
  if (!base || base === '.' || base === '..') return 'file.bin';
  return base.slice(0, 120);
}

export function buildTelContentFilename(item: TelegramContentItem): string {
  const d = new Date(item.createdAt);
  const ts = Number.isNaN(d.getTime())
    ? new Date().toISOString().replace(/[:.]/g, '-').slice(0, 19)
    : d.toISOString().replace('T', '_').replace(/:/g, '-').slice(0, 19);
  const prefix = `${ts}_msg-${item.telegramMessageId}`;
  if (item.fileId) {
    const name = sanitizeFileName(item.fileName ?? `${item.contentType}.bin`);
    return `${prefix}_${name}`;
  }
  return `${prefix}.txt`;
}

function buildMetadataLines(item: TelegramContentItem): string[] {
  const senderLabel = [item.senderName, item.senderUsername ? `@${item.senderUsername}` : '']
    .filter(Boolean)
    .join(' ');
  const lines = [
    `From: ${senderLabel || item.senderId} (ID: ${item.senderId})`,
    `Date: ${item.createdAt}`,
    `Message ID: ${item.telegramMessageId}`,
  ];
  if (item.forwardedFrom) lines.push(`Forwarded From: ${item.forwardedFrom}`);
  if (item.mediaGroupId) lines.push(`Media Group: ${item.mediaGroupId}`);
  if (item.replyToMessageId) lines.push(`Reply To Message ID: ${item.replyToMessageId}`);
  if (item.replyToFile) lines.push(`Reply To File: ${item.replyToFile}`);
  if (item.replyToMediaGroupId) lines.push(`Reply To Media Group: ${item.replyToMediaGroupId}`);
  return lines;
}

async function appendManifestEntry(telDir: string, item: TelegramContentItem, filename: string): Promise<void> {
  const entry = {
    id: item.id,
    messageId: item.telegramMessageId,
    contentType: item.contentType,
    file: filename,
    originalFileName: item.fileName,
    mediaGroupId: item.mediaGroupId,
    forwardedFrom: item.forwardedFrom,
    replyToMessageId: item.replyToMessageId,
    replyToFile: item.replyToFile,
    replyToMediaGroupId: item.replyToMediaGroupId,
    text: item.text,
    caption: item.caption,
    createdAt: item.createdAt,
  };
  await fs.appendFile(path.join(telDir, '_manifest.jsonl'), JSON.stringify(entry) + '\n', 'utf8');
}

export async function saveTelegramItemToDisk(
  item: TelegramContentItem,
  options: {
    workerUrl: string;
    deviceToken: string;
    homeDir?: string;
    fetchFn?: typeof fetch;
  }
): Promise<{ savedPath: string }> {
  const telDir = resolveTelTargetDir(item.folderName, item.subpath, options.homeDir);
  await fs.mkdir(telDir, { recursive: true });

  const filename = buildTelContentFilename(item);
  const targetPath = path.join(telDir, filename);
  const fetchImpl = options.fetchFn ?? fetch;

  if (item.fileId) {
    const url = `${options.workerUrl.replace(/\/$/, '')}/api/telegram/file/${encodeURIComponent(item.fileId)}`;
    const res = await fetchImpl(url, {
      headers: { Authorization: `Bearer ${options.deviceToken}` },
    });
    if (!res.ok) {
      const errText = await res.text().catch(() => '');
      throw new Error(`Failed to download Telegram file (${res.status}): ${errText.slice(0, 200)}`);
    }
    const buf = Buffer.from(await res.arrayBuffer());
    await fs.writeFile(targetPath, buf);

    if (item.caption && item.caption.trim()) {
      const captionContent = [
        ...buildMetadataLines(item),
        `File: ${filename}`,
        '---',
        item.caption,
        '',
      ].join('\n');
      await fs.writeFile(`${targetPath}.caption.txt`, captionContent, 'utf8');
    }
    await appendManifestEntry(telDir, item, filename);
    return { savedPath: targetPath };
  }

  const textContent = [
    ...buildMetadataLines(item),
    '---',
    item.text ?? item.caption ?? '',
    '',
  ].join('\n');
  await fs.writeFile(targetPath, textContent, 'utf8');
  await appendManifestEntry(telDir, item, filename);
  return { savedPath: targetPath };
}
