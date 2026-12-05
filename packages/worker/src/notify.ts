export async function sendTelegramAlert(
  botToken: string | undefined,
  chatId: string | undefined,
  title: string,
  detail: string
): Promise<boolean> {
  if (!botToken || !chatId) return false;
  try {
    const text = `[remote-agy] ${title}\n${detail}`;
    const res = await fetch(`https://api.telegram.org/bot${encodeURIComponent(botToken)}/sendMessage`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        chat_id: chatId,
        text,
        disable_web_page_preview: true,
      }),
    });
    return res.ok;
  } catch {
    return false;
  }
}
