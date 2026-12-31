import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { describe, expect, it } from 'vitest';
import type { TelegramContentItem } from '@remote-agy/core';
import {
  createTelSubdir,
  listTelSubdirs,
  resolveTelContentDir,
  resolveTelTargetDir,
  sanitizeFolderName,
  sanitizeSubpath,
  saveTelegramItemToDisk,
} from '../telegram-receiver.js';

describe('telegram-receiver', () => {
  it('resolves TelContent next to Projects under homeDir', () => {
    expect(resolveTelContentDir('TelContent', '/home/ubuntu')).toBe('/home/ubuntu/TelContent');
    expect(sanitizeFolderName('../etc/passwd')).toBe('.._etc_passwd');
    expect(sanitizeFolderName('..')).toBe('TelContent');
  });

  it('saves text messages into ~/TelContent', async () => {
    const tmpHome = await fs.mkdtemp(path.join(os.tmpdir(), 'ragy-tg-'));
    try {
      const item: TelegramContentItem = {
        id: 'tg_1',
        telegramMessageId: 101,
        senderId: '12345',
        senderName: 'Soheil',
        chatId: '12345',
        contentType: 'text',
        text: 'Deploy note: check port 3000',
        folderName: 'TelContent',
        subpath: '',
        status: 'queued',
        createdAt: '2026-12-17T09:00:00.000Z',
      };

      const { savedPath } = await saveTelegramItemToDisk(item, {
        workerUrl: 'https://example.workers.dev',
        deviceToken: 'tok_123',
        homeDir: tmpHome,
      });

      expect(savedPath.startsWith(path.join(tmpHome, 'TelContent'))).toBe(true);
      const written = await fs.readFile(savedPath, 'utf8');
      expect(written).toContain('Deploy note: check port 3000');
      expect(written).toContain('ID: 12345');
    } finally {
      await fs.rm(tmpHome, { recursive: true, force: true });
    }
  });

  it('downloads media files via worker proxy and saves caption sidecar', async () => {
    const tmpHome = await fs.mkdtemp(path.join(os.tmpdir(), 'ragy-tg-file-'));
    try {
      const item: TelegramContentItem = {
        id: 'tg_2',
        telegramMessageId: 202,
        senderId: '12345',
        chatId: '12345',
        contentType: 'document',
        fileId: 'file_abc',
        fileName: 'report.txt',
        caption: 'Monthly report',
        folderName: 'TelContent',
        subpath: '',
        status: 'queued',
        createdAt: '2026-12-17T09:05:00.000Z',
      };

      const mockFetch: typeof fetch = async (input, init) => {
        expect(String(input)).toBe('https://example.workers.dev/api/telegram/file/file_abc');
        expect((init?.headers as Record<string, string>)?.Authorization).toBe('Bearer tok_123');
        return new Response('PDF_BYTES_HERE', { status: 200 });
      };

      const { savedPath } = await saveTelegramItemToDisk(item, {
        workerUrl: 'https://example.workers.dev',
        deviceToken: 'tok_123',
        homeDir: tmpHome,
        fetchFn: mockFetch,
      });

      expect(await fs.readFile(savedPath, 'utf8')).toBe('PDF_BYTES_HERE');
      expect(await fs.readFile(`${savedPath}.caption.txt`, 'utf8')).toContain('Monthly report');
    } finally {
      await fs.rm(tmpHome, { recursive: true, force: true });
    }
  });

  it('supports nested Persian and English subfolders safely', async () => {
    const tmpHome = await fs.mkdtemp(path.join(os.tmpdir(), 'ragy-tg-nested-'));
    try {
      expect(sanitizeSubpath('taranekabiri/محصولات')).toBe('taranekabiri/محصولات');
      expect(sanitizeSubpath('../../secret/محصولات')).toBe('secret/محصولات');

      const created = await createTelSubdir('TelContent', 'taranekabiri/محصولات', tmpHome);
      expect(created).toBe('taranekabiri/محصولات');

      const rootDirs = await listTelSubdirs('TelContent', '', tmpHome);
      expect(rootDirs).toEqual(['taranekabiri']);

      const childDirs = await listTelSubdirs('TelContent', 'taranekabiri', tmpHome);
      expect(childDirs).toEqual(['محصولات']);

      const resolved = resolveTelTargetDir('TelContent', 'taranekabiri/محصولات', tmpHome);
      expect(resolved).toBe(path.join(tmpHome, 'TelContent', 'taranekabiri', 'محصولات'));
    } finally {
      await fs.rm(tmpHome, { recursive: true, force: true });
    }
  });

  it('writes forwardedFrom, replyTo, and mediaGroupId into .txt header and _manifest.jsonl', async () => {
    const tmpHome = await fs.mkdtemp(path.join(os.tmpdir(), 'ragy-tg-meta-'));
    try {
      const item: TelegramContentItem = {
        id: 'tg_meta_1',
        telegramMessageId: 305,
        senderId: '12345',
        senderName: 'Soheil',
        chatId: '12345',
        contentType: 'text',
        text: 'پارچه کتان',
        forwardedFrom: 'TARANEH',
        replyToMessageId: 300,
        replyToFile: '5.jpg',
        replyToMediaGroupId: 'grp_55',
        folderName: 'TelContent',
        subpath: '',
        status: 'queued',
        createdAt: '2026-12-17T10:00:00.000Z',
      };

      const { savedPath } = await saveTelegramItemToDisk(item, {
        workerUrl: 'https://example.workers.dev',
        deviceToken: 'tok_123',
        homeDir: tmpHome,
      });

      const txt = await fs.readFile(savedPath, 'utf8');
      expect(txt).toContain('Forwarded From: TARANEH');
      expect(txt).toContain('Reply To Message ID: 300');
      expect(txt).toContain('Reply To File: 5.jpg');
      expect(txt).toContain('Reply To Media Group: grp_55');

      const manifest = await fs.readFile(path.join(tmpHome, 'TelContent', '_manifest.jsonl'), 'utf8');
      const parsed = JSON.parse(manifest.trim());
      expect(parsed.forwardedFrom).toBe('TARANEH');
      expect(parsed.replyToFile).toBe('5.jpg');
      expect(parsed.replyToMediaGroupId).toBe('grp_55');
    } finally {
      await fs.rm(tmpHome, { recursive: true, force: true });
    }
  });
});
