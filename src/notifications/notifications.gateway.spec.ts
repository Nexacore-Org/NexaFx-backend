import { NotificationsGateway, NOTIFICATION_EVENT } from './notifications.gateway';

describe('NotificationsGateway', () => {
  it("emits 'notification' to the user's room with the payload", () => {
    const gateway = new NotificationsGateway({} as any);
    const emit = jest.fn();
    const to = jest.fn().mockReturnValue({ emit });
    (gateway as any).server = { to };

    const payload = { id: 'n1', userId: 'user-123', title: 'Hello' };
    gateway.sendToUser('user-123', NOTIFICATION_EVENT, payload);

    expect(to).toHaveBeenCalledWith('user:user-123');
    expect(emit).toHaveBeenCalledWith('notification', payload);
  });
});