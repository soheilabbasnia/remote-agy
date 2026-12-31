import { describe, expect, it } from 'vitest';
import { buildFolderMenuPayload, extractTelegramContent, sanitizeTelegramSubpath } from '../telegram.js';

describe('extractTelegramContent', () => {
  it('extracts plain text message with sender info', () => {
    const res = extractTelegramContent({
      message_id: 42,
      from: { id: 123456, first_name: 'Soheil', username: 'soheil_dev' },
      chat: { id: 123456, type: 'private' },
      date: 1734430000,
      text: 'Hello server!',
    });

    expect(res).toEqual({
      telegramMessageId: 42,
      senderId: '123456',
      senderUsername: 'soheil_dev',
      senderName: 'Soheil',
      chatId: '123456',
      contentType: 'text',
      text: 'Hello server!',
      caption: undefined,
    });
  });

  it('picks largest photo size and preserves caption', () => {
    const res = extractTelegramContent({
      message_id: 77,
      from: { id: 999, first_name: 'Ali' },
      chat: { id: 999, type: 'private' },
      date: 1734430000,
      caption: 'Screenshot',
      photo: [
        { file_id: 'small', file_unique_id: 's1', width: 90, height: 90, file_size: 1000 },
        { file_id: 'large', file_unique_id: 'l1', width: 1280, height: 720, file_size: 85000 },
      ],
    });

    expect(res?.contentType).toBe('photo');
    expect(res?.fileId).toBe('large');
    expect(res?.fileName).toBe('photo_77.jpg');
    expect(res?.caption).toBe('Screenshot');
  });

  it('extracts document metadata', () => {
    const res = extractTelegramContent({
      message_id: 88,
      from: { id: 555 },
      chat: { id: 555, type: 'private' },
      date: 1734430000,
      document: {
        file_id: 'doc-123',
        file_name: 'notes.pdf',
        mime_type: 'application/pdf',
        file_size: 4096,
      },
    });

    expect(res?.contentType).toBe('document');
    expect(res?.fileId).toBe('doc-123');
    expect(res?.fileName).toBe('notes.pdf');
    expect(res?.mimeType).toBe('application/pdf');
    expect(res?.fileSize).toBe(4096);
  });

  it('sanitizes nested subpaths and builds folder menu inline keyboard', () => {
    expect(sanitizeTelegramSubpath('taranekabiri/محصولات')).toBe('taranekabiri/محصولات');
    const menu = buildFolderMenuPayload({
      folderName: 'TelContent',
      currentSubpath: 'taranekabiri',
      dirs: ['محصولات', 'بنرها'],
      serverOnline: true,
    });
    expect(menu.text).toContain('TelContent/taranekabiri');
    const kb = (menu.reply_markup as { inline_keyboard: Array<Array<{ text: string; callback_data: string }>> })
      .inline_keyboard;
    expect(kb[0]?.[0]).toEqual({ text: '📂 محصولات', callback_data: 'tg:cd:0' });
    expect(kb[0]?.[1]).toEqual({ text: '📂 بنرها', callback_data: 'tg:cd:1' });
  });

  it('extracts forward_origin, media_group_id, and reply_to_message file', () => {
    const res = extractTelegramContent({
      message_id: 205,
      from: { id: 123, first_name: 'Soheil' },
      chat: { id: 123, type: 'private' },
      date: 1734430000,
      forward_origin: {
        type: 'channel',
        chat: { id: -1001, type: 'channel', title: 'TARANEH' },
      },
      reply_to_message: {
        message_id: 199,
        chat: { id: 123, type: 'private' },
        date: 1734429990,
        media_group_id: 'grp_99',
        document: { file_id: 'f5', file_name: '5.jpg' },
      },
      text: 'پارچه کتان',
    });

    expect(res?.forwardedFrom).toBe('TARANEH');
    expect(res?.replyToMessageId).toBe(199);
    expect(res?.replyToFile).toBe('5.jpg');
    expect(res?.replyToMediaGroupId).toBe('grp_99');
  });
});
