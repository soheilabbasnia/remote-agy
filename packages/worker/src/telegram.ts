import type { TelegramContentType } from '@remote-agy/core';

export interface TelegramUser {
  id: number;
  is_bot?: boolean;
  first_name?: string;
  last_name?: string;
  username?: string;
}

export interface TelegramChat {
  id: number;
  type: string;
  title?: string;
  username?: string;
  first_name?: string;
  last_name?: string;
}

export interface TelegramPhotoSize {
  file_id: string;
  file_unique_id: string;
  width: number;
  height: number;
  file_size?: number;
}

export interface TelegramFileBase {
  file_id: string;
  file_unique_id?: string;
  file_name?: string;
  mime_type?: string;
  file_size?: number;
}

export interface TelegramForwardOrigin {
  type: string;
  sender_user?: TelegramUser;
  sender_user_name?: string;
  sender_chat?: TelegramChat;
  chat?: TelegramChat;
}

export interface TelegramMessage {
  message_id: number;
  from?: TelegramUser;
  chat: TelegramChat;
  date: number;
  media_group_id?: string;
  forward_origin?: TelegramForwardOrigin;
  forward_from?: TelegramUser;
  forward_from_chat?: TelegramChat;
  forward_sender_name?: string;
  reply_to_message?: TelegramMessage;
  text?: string;
  caption?: string;
  photo?: TelegramPhotoSize[];
  document?: TelegramFileBase;
  video?: TelegramFileBase;
  audio?: TelegramFileBase & { title?: string; performer?: string };
  voice?: TelegramFileBase;
  animation?: TelegramFileBase;
  video_note?: TelegramFileBase;
  sticker?: TelegramFileBase & { emoji?: string };
}

export interface TelegramCallbackQuery {
  id: string;
  from: TelegramUser;
  message?: TelegramMessage;
  data?: string;
}

export interface TelegramUpdate {
  update_id: number;
  message?: TelegramMessage;
  edited_message?: TelegramMessage;
  callback_query?: TelegramCallbackQuery;
}

export function sanitizeTelegramSubpath(subpath?: string): string {
  if (!subpath) return '';
  const rawSegments = subpath.replace(/\\/g, '/').split('/');
  const safeSegments: string[] = [];
  for (const raw of rawSegments) {
    const cleaned = raw.replace(/[\u0000-\u001f\u007f<>:"/\\|?*]/g, '').trim();
    if (!cleaned || cleaned === '.' || cleaned === '..') continue;
    safeSegments.push(cleaned.slice(0, 100));
  }
  return safeSegments.join('/');
}

export interface ParsedTelegramContent {
  telegramMessageId: number;
  senderId: string;
  senderUsername?: string;
  senderName?: string;
  chatId: string;
  contentType: TelegramContentType;
  text?: string;
  caption?: string;
  fileId?: string;
  fileName?: string;
  mimeType?: string;
  fileSize?: number;
  mediaGroupId?: string;
  forwardedFrom?: string;
  replyToMessageId?: number;
  replyToFile?: string;
  replyToMediaGroupId?: string;
}

function formatUserDisplay(u?: TelegramUser): string | undefined {
  if (!u) return undefined;
  const full = [u.first_name, u.last_name].filter(Boolean).join(' ').trim();
  if (full && u.username) return `${full} (@${u.username})`;
  return full || (u.username ? `@${u.username}` : String(u.id));
}

function formatChatDisplay(c?: TelegramChat): string | undefined {
  if (!c) return undefined;
  const title = c.title || [c.first_name, c.last_name].filter(Boolean).join(' ').trim();
  if (title && c.username) return `${title} (@${c.username})`;
  return title || (c.username ? `@${c.username}` : String(c.id));
}

export function extractForwardedFrom(msg: TelegramMessage): string | undefined {
  const origin = msg.forward_origin;
  if (origin) {
    if (origin.sender_user) return formatUserDisplay(origin.sender_user);
    if (origin.sender_user_name) return origin.sender_user_name;
    if (origin.sender_chat) return formatChatDisplay(origin.sender_chat);
    if (origin.chat) return formatChatDisplay(origin.chat);
  }
  if (msg.forward_from) return formatUserDisplay(msg.forward_from);
  if (msg.forward_from_chat) return formatChatDisplay(msg.forward_from_chat);
  if (msg.forward_sender_name) return msg.forward_sender_name;
  return undefined;
}

function extractReplyFileName(reply?: TelegramMessage): string | undefined {
  if (!reply) return undefined;
  if (reply.document?.file_name) return reply.document.file_name;
  if (reply.video?.file_name) return reply.video.file_name;
  if (reply.audio?.file_name) return reply.audio.file_name;
  if (reply.animation?.file_name) return reply.animation.file_name;
  if (reply.photo && reply.photo.length > 0) return `photo_${reply.message_id}.jpg`;
  if (reply.voice) return `voice_${reply.message_id}.ogg`;
  return undefined;
}

function extFromMime(mime?: string, fallback = 'bin'): string {
  if (!mime) return fallback;
  const map: Record<string, string> = {
    'image/jpeg': 'jpg',
    'image/png': 'png',
    'image/webp': 'webp',
    'image/gif': 'gif',
    'video/mp4': 'mp4',
    'audio/mpeg': 'mp3',
    'audio/ogg': 'ogg',
    'audio/mp4': 'm4a',
    'application/pdf': 'pdf',
    'application/zip': 'zip',
    'text/plain': 'txt',
  };
  return map[mime.toLowerCase()] ?? fallback;
}

export function extractTelegramContent(msg: TelegramMessage): ParsedTelegramContent | null {
  const senderId = String(msg.from?.id ?? msg.chat.id);
  const chatId = String(msg.chat.id);
  const senderUsername = msg.from?.username ?? msg.chat.username;
  const fullName = [msg.from?.first_name, msg.from?.last_name].filter(Boolean).join(' ').trim();
  const senderName = fullName || msg.chat.title || undefined;

  const base = {
    telegramMessageId: msg.message_id,
    senderId,
    senderUsername,
    senderName,
    chatId,
    caption: msg.caption,
    mediaGroupId: msg.media_group_id,
    forwardedFrom: extractForwardedFrom(msg),
    replyToMessageId: msg.reply_to_message?.message_id,
    replyToFile: extractReplyFileName(msg.reply_to_message),
    replyToMediaGroupId: msg.reply_to_message?.media_group_id,
  };

  if (msg.document) {
    return {
      ...base,
      contentType: 'document',
      fileId: msg.document.file_id,
      fileName: msg.document.file_name ?? `document_${msg.message_id}.${extFromMime(msg.document.mime_type)}`,
      mimeType: msg.document.mime_type,
      fileSize: msg.document.file_size,
    };
  }
  if (msg.photo && msg.photo.length > 0) {
    const largest = msg.photo[msg.photo.length - 1]!;
    return {
      ...base,
      contentType: 'photo',
      fileId: largest.file_id,
      fileName: `photo_${msg.message_id}.jpg`,
      mimeType: 'image/jpeg',
      fileSize: largest.file_size,
    };
  }
  if (msg.video) {
    return {
      ...base,
      contentType: 'video',
      fileId: msg.video.file_id,
      fileName: msg.video.file_name ?? `video_${msg.message_id}.${extFromMime(msg.video.mime_type, 'mp4')}`,
      mimeType: msg.video.mime_type ?? 'video/mp4',
      fileSize: msg.video.file_size,
    };
  }
  if (msg.audio) {
    return {
      ...base,
      contentType: 'audio',
      fileId: msg.audio.file_id,
      fileName: msg.audio.file_name ?? `audio_${msg.message_id}.${extFromMime(msg.audio.mime_type, 'mp3')}`,
      mimeType: msg.audio.mime_type ?? 'audio/mpeg',
      fileSize: msg.audio.file_size,
    };
  }
  if (msg.voice) {
    return {
      ...base,
      contentType: 'voice',
      fileId: msg.voice.file_id,
      fileName: `voice_${msg.message_id}.${extFromMime(msg.voice.mime_type, 'ogg')}`,
      mimeType: msg.voice.mime_type ?? 'audio/ogg',
      fileSize: msg.voice.file_size,
    };
  }
  if (msg.animation) {
    return {
      ...base,
      contentType: 'animation',
      fileId: msg.animation.file_id,
      fileName: msg.animation.file_name ?? `animation_${msg.message_id}.${extFromMime(msg.animation.mime_type, 'mp4')}`,
      mimeType: msg.animation.mime_type ?? 'video/mp4',
      fileSize: msg.animation.file_size,
    };
  }
  if (msg.video_note) {
    return {
      ...base,
      contentType: 'video_note',
      fileId: msg.video_note.file_id,
      fileName: `video_note_${msg.message_id}.mp4`,
      mimeType: 'video/mp4',
      fileSize: msg.video_note.file_size,
    };
  }
  if (msg.sticker) {
    return {
      ...base,
      contentType: 'sticker',
      fileId: msg.sticker.file_id,
      fileName: `sticker_${msg.message_id}.webp`,
      mimeType: 'image/webp',
      fileSize: msg.sticker.file_size,
    };
  }
  if (typeof msg.text === 'string' && msg.text.length > 0) {
    return {
      ...base,
      contentType: 'text',
      text: msg.text,
    };
  }
  return null;
}

export async function telegramApi<T = unknown>(
  botToken: string,
  method: string,
  body?: Record<string, unknown>
): Promise<{ ok: boolean; result?: T; description?: string }> {
  const res = await fetch(`https://api.telegram.org/bot${encodeURIComponent(botToken)}/${method}`, {
    method: body ? 'POST' : 'GET',
    headers: body ? { 'Content-Type': 'application/json' } : undefined,
    body: body ? JSON.stringify(body) : undefined,
  });
  return (await res.json()) as { ok: boolean; result?: T; description?: string };
}

export async function sendTelegramReply(
  botToken: string,
  chatId: string,
  text: string,
  replyMarkup?: Record<string, unknown>
): Promise<void> {
  try {
    await telegramApi(botToken, 'sendMessage', {
      chat_id: chatId,
      text,
      disable_web_page_preview: true,
      ...(replyMarkup ? { reply_markup: replyMarkup } : {}),
    });
  } catch {
    // Best-effort reply
  }
}

export async function editTelegramMessage(
  botToken: string,
  chatId: string,
  messageId: number,
  text: string,
  replyMarkup?: Record<string, unknown>
): Promise<void> {
  try {
    await telegramApi(botToken, 'editMessageText', {
      chat_id: chatId,
      message_id: messageId,
      text,
      disable_web_page_preview: true,
      ...(replyMarkup ? { reply_markup: replyMarkup } : {}),
    });
  } catch {
    // Best-effort edit
  }
}

export async function answerTelegramCallback(
  botToken: string,
  callbackQueryId: string,
  text?: string
): Promise<void> {
  try {
    await telegramApi(botToken, 'answerCallbackQuery', {
      callback_query_id: callbackQueryId,
      ...(text ? { text } : {}),
    });
  } catch {
    // Best-effort answer
  }
}

export const TELEGRAM_PERSISTENT_KEYBOARD = {
  keyboard: [[{ text: '📁 مدیریت پوشه‌ها' }, { text: '📍 مسیر فعلی' }]],
  resize_keyboard: true,
  is_persistent: true,
};

export function buildFolderMenuPayload(params: {
  folderName: string;
  currentSubpath: string;
  dirs: string[];
  serverOnline: boolean;
  error?: string;
}): { text: string; reply_markup: Record<string, unknown> } {
  const fullDisplay = params.currentSubpath
    ? `${params.folderName}/${params.currentSubpath}`
    : `${params.folderName} (ریشه)`;

  const lines = [
    `📁 مسیر ذخیره فعلی:`,
    `${fullDisplay}`,
    '',
  ];
  if (!params.serverOnline) {
    lines.push('⚠️ سرور در حال حاضر آفلاین است (لیست پوشه‌ها ممکن است در دسترس نباشد).');
  } else if (params.error) {
    lines.push(`⚠️ خطا: ${params.error}`);
  } else if (params.dirs.length === 0) {
    lines.push('این پوشه هنوز زیرپوشه‌ای ندارد.');
  } else {
    lines.push('برای ورود به هر پوشه روی آن کلیک کنید:');
  }
  lines.push('', 'هر متن یا فایلی بفرستید در همین مسیر ذخیره می‌شود.');

  const rows: Array<Array<{ text: string; callback_data: string }>> = [];
  for (let i = 0; i < params.dirs.length; i += 2) {
    const row: Array<{ text: string; callback_data: string }> = [
      { text: `📂 ${params.dirs[i]!}`, callback_data: `tg:cd:${i}` },
    ];
    if (params.dirs[i + 1]) {
      row.push({ text: `📂 ${params.dirs[i + 1]!}`, callback_data: `tg:cd:${i + 1}` });
    }
    rows.push(row);
  }

  const navRow: Array<{ text: string; callback_data: string }> = [];
  if (params.currentSubpath) {
    navRow.push({ text: '⬆️ پوشه قبلی', callback_data: 'tg:up' });
    navRow.push({ text: '🏠 ریشه', callback_data: 'tg:root' });
  }
  if (navRow.length > 0) rows.push(navRow);

  rows.push([
    { text: '➕ ساخت پوشه جدید', callback_data: 'tg:new' },
    { text: '🔄 بروزرسانی', callback_data: 'tg:ref' },
  ]);

  return {
    text: lines.join('\n'),
    reply_markup: { inline_keyboard: rows },
  };
}
