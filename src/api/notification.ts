import { decodeNotificationMessage, NotificationData } from '../filler/notification-format';
import ConnectionManager from '../connections/manager';
import logger from '../utils/logger';

const SUBSCRIBE_RETRY_MS = 5_000;

export type NotificationListener = (notifications: NotificationData[]) => Promise<any>;

export default class ApiNotificationReceiver {
    private readonly channelName: string;
    private readonly listeners: Array<{channel: string, callback: NotificationListener}>;

    constructor(readonly connection: ConnectionManager, readonly readerName: string) {
        this.channelName = ['eosio-contract-api', this.connection.chain.name, this.readerName, 'api'].join(':');
        this.listeners = [];

        this.startListening();
    }

    startListening(): void {
        this.connection.redis.ioRedisSub.setMaxListeners(this.connection.redis.ioRedisSub.getMaxListeners() + 1);
        this.connection.redis.ioRedisSub.on('message', async (channel, message) => {
            if (channel !== this.channelName) {
                return;
            }

            let notifications: NotificationData[];

            // The channel is internal, but the message is still untrusted
            // input and a throw here becomes an unhandled rejection. A
            // message that does not decode is logged and dropped whole, so
            // no consumer ever sees a notification with a missing
            // transaction.
            try {
                notifications = decodeNotificationMessage(message);
            } catch (error) {
                logger.warn('Skipping malformed api notification message', {
                    channel,
                    length: message.length,
                    error: error instanceof Error ? error.message : String(error)
                });

                return;
            }

            const promises = [];

            logger.debug('received api notifications', notifications);

            for (const listener of this.listeners) {
                const filteredNotifications = notifications.filter(row => row.channel === listener.channel || !row.channel);

                if (filteredNotifications.length === 0) {
                    continue;
                }

                promises.push(listener.callback(filteredNotifications));
            }

            try {
                await Promise.all(promises);
            } catch (error) {
                logger.error('Error while processing api notification', error);
            }
        });

        this.subscribe();
    }

    // iovalkey repeats a subscription after a reconnect only when it succeeded
    // once, so a Redis that is down at the start needs this loop.
    private subscribe(): void {
        this.connection.redis.ioRedisSub.subscribe(this.channelName).catch(error => {
            logger.warn('Subscription to api notifications failed, trying again', {
                channel: this.channelName,
                error: error instanceof Error ? error.message : String(error)
            });

            setTimeout(() => this.subscribe(), SUBSCRIBE_RETRY_MS).unref();
        });
    }

    onData(channel: string, listener: NotificationListener): () => void {
        const element = {channel, callback: listener};

        this.listeners.push(element);

        return (): void => {
            const index = this.listeners.indexOf(element);

            if (index >= 0) {
                this.listeners.splice(index, 1);
            }
        };
    }
}


