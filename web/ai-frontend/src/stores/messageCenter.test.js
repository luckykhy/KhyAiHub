import { beforeEach, describe, expect, it, vi } from 'vitest';
import { createPinia, setActivePinia } from 'pinia';

vi.mock('@/api/messageCenter', () => ({
  listMessageSessions: vi.fn(),
  listSessionMessages: vi.fn(),
  sendSessionMessage: vi.fn(),
  markSessionRead: vi.fn(),
  listMessageNotifications: vi.fn(),
  updateMessageNotification: vi.fn(),
  getMessagePreferences: vi.fn(),
  updateMessagePreferences: vi.fn(),
}));

vi.mock('@/stores/crossPlatform', () => ({
  useCrossPlatformStore: () => ({
    init: vi.fn(),
    deviceId: 'device-1',
    messageCenterEvents: [],
  }),
}));

import * as api from '@/api/messageCenter';
import { useMessageCenterStore } from './messageCenter';

beforeEach(() => {
  setActivePinia(createPinia());
  vi.clearAllMocks();
});

describe('message center store', () => {
  it('loads sessions and opens a thread with read-through', async () => {
    api.listMessageSessions.mockResolvedValue([
      { session_id: 's1', title: 'CLI', unreadCount: 2, last_message_seq: 2 },
    ]);
    api.listSessionMessages.mockResolvedValue([
      { message_id: 'm1', session_id: 's1', seq: 1, body_text: 'hello' },
    ]);
    api.markSessionRead.mockResolvedValue({ state: { last_read_seq: 2 } });
    const store = useMessageCenterStore();
    await store.init();
    expect(store.unreadCount).toBe(2);
    await store.openSession('s1');
    expect(store.messages).toHaveLength(1);
    expect(api.markSessionRead).toHaveBeenCalledWith('s1', 2);
  });

  it('sends through the active session and appends the authoritative message', async () => {
    api.listMessageSessions.mockResolvedValue([
      { session_id: 's1', title: 'CLI', unreadCount: 0, last_message_seq: 0 },
    ]);
    api.listMessageNotifications.mockResolvedValue([]);
    api.getMessagePreferences.mockResolvedValue([]);
    api.sendSessionMessage.mockResolvedValue({
      message: { message_id: 'm2', session_id: 's1', seq: 1, body_text: 'reply' },
    });
    const store = useMessageCenterStore();
    await store.init();
    await store.send('reply', { clientMessageId: 'c1' });
    expect(api.sendSessionMessage).toHaveBeenCalledWith('s1', expect.objectContaining({
      body: 'reply',
      clientMessageId: 'c1',
      originDeviceId: 'device-1',
    }));
    expect(store.messages.at(-1).message_id).toBe('m2');
  });
});
