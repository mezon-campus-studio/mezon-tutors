import { Injectable, OnModuleDestroy, OnModuleInit } from '@nestjs/common';
import { AppConfigService } from '../../shared/services/app-config.service';
import { ChannelMessageContent, ChannelType, MezonClient } from 'mezon-sdk';
import { User as MezonUser } from 'mezon-sdk/dist/cjs/mezon-client/structures/User';
import { TextChannel } from 'mezon-sdk/dist/cjs/mezon-client/structures/TextChannel';
import { Message } from 'mezon-sdk/dist/cjs/mezon-client/structures/Message';

type SdkSocketManagerState = {
  isOpen(): boolean;
  closeSocket(): void;
  isRetrying?: boolean;
  isHardDisconnect?: boolean;
};

@Injectable()
export class MezonBotService implements OnModuleInit, OnModuleDestroy {
  private static readonly WATCHDOG_INTERVAL_MS = 60_000;
  private static readonly RELOGIN_COOLDOWN_MS = 5 * 60_000;
  private static readonly STALLED_RECONNECT_MS = 10 * 60_000;

  private client: MezonClient;
  private connectedOnce = false;
  private reconnecting = false;
  private nextReloginAllowedAt = 0;
  private disconnectedSince: number | null = null;
  private watchdog?: ReturnType<typeof setInterval>;

  constructor(private readonly appConfig: AppConfigService) {
    if (!this.isConfigured()) {
      throw new Error('MezonBot is not configured');
    }

    this.client = new MezonClient({
      botId: this.appConfig.mezonBotConfig.botId,
      token: this.appConfig.mezonBotConfig.botToken,
    });
  }

  onModuleInit() {
    if (!this.appConfig.runsBackgroundJobs) {
      console.info(
        `[MezonBot] role=${this.appConfig.appRole}: bot connection disabled on this instance`
      );
      return;
    }

    void this.relogin();
    this.watchdog = setInterval(() => {
      this.checkConnection().catch((error) => {
        console.error('[MezonBot] Connection watchdog failed:', error);
      });
    }, MezonBotService.WATCHDOG_INTERVAL_MS);
  }

  onModuleDestroy() {
    if (this.watchdog) {
      clearInterval(this.watchdog);
      this.watchdog = undefined;
    }
  }

  private sdkSocketManager(): SdkSocketManagerState | undefined {
    const socketManager = (this.client as unknown as { socketManager?: SdkSocketManagerState })
      .socketManager;
    if (typeof socketManager?.isOpen !== 'function' || typeof socketManager.closeSocket !== 'function') {
      return undefined;
    }
    return socketManager;
  }

  private async checkConnection(): Promise<void> {
    if (this.reconnecting) {
      return;
    }

    const socketManager = this.sdkSocketManager();
    if (!socketManager) {
      if (!this.connectedOnce && Date.now() >= this.nextReloginAllowedAt) {
        await this.relogin();
      }
      return;
    }

    if (socketManager.isOpen()) {
      this.disconnectedSince = null;
      return;
    }

    const now = Date.now();
    this.disconnectedSince ??= now;

    if (socketManager.isRetrying || now < this.nextReloginAllowedAt) {
      return;
    }

    const downForMs = now - this.disconnectedSince;
    const sdkGaveUp = socketManager.isHardDisconnect === true;
    const sdkStalled = downForMs >= MezonBotService.STALLED_RECONNECT_MS;
    if (!sdkGaveUp && !sdkStalled) {
      return;
    }

    console.warn(
      `[MezonBot] Gateway down for ${Math.round(downForMs / 1000)}s (SDK ${sdkGaveUp ? 'gave up' : 'stalled'}); logging in again`
    );
    await this.relogin();
  }

  private async relogin(): Promise<void> {
    if (this.reconnecting) {
      return;
    }
    this.reconnecting = true;

    try {
      this.sdkSocketManager()?.closeSocket();
      await this.client.login();
      this.connectedOnce = true;
      this.disconnectedSince = null;
      console.info('[MezonBot] Connected to Mezon gateway');
    } catch (error) {
      this.nextReloginAllowedAt = Date.now() + MezonBotService.RELOGIN_COOLDOWN_MS;
      console.error(
        `[MezonBot] Login failed; next attempt in ${MezonBotService.RELOGIN_COOLDOWN_MS / 60_000} min:`,
        error instanceof Error ? error.message : error
      );
    } finally {
      this.reconnecting = false;
    }
  }

  isConfigured() {
    const config = this.appConfig.mezonBotConfig;
    return Boolean(config.botId && config.botToken);
  }

  getClient() {
    return this.client;
  }

  private async getChannel(channelId: string): Promise<TextChannel> {
    const channel = await this.client.channels.fetch(channelId);
    if (!channel) {
      const channel = await this.client.channels.get(channelId);
      if (!channel) {
        throw new Error('Channel not found');
      }
      return channel;
    }
    return channel;
  }

  private async getMessage(channel: TextChannel, messageId: string): Promise<Message> {
    const message = await channel.messages.fetch(messageId);
    if (!message) {
      const message = await channel.messages.get(messageId);
      if (!message) {
        throw new Error('Message not found');
      }
      return message;
    }
    return message;
  }

  async sendDMToUser(mezonId: string, messageContent: ChannelMessageContent): Promise<void> {
    let userFetched: MezonUser;
    try {
      userFetched = await this.client.users.fetch(mezonId);
      await userFetched.sendDM(messageContent);
    } catch (error) {
      console.error('Error sending DM to user:', mezonId, '| Error:', error);
    }
  }

  async sendChannelMessage(channelId: string, messageContent: ChannelMessageContent) {
    try {
      const channel = await this.getChannel(channelId);

      await channel.send(messageContent);
    } catch (error) {
      console.error('Error sending channel message:', channelId, '| Error:', error);
    }
  }

  async replyMessage(channelId: string, messageId: string, messageContent: ChannelMessageContent) {
    try {
      const channel = await this.getChannel(channelId);
      const messageFetched = await this.getMessage(channel, messageId);

      return await messageFetched.reply(messageContent);
    } catch (error) {
      console.error('Error replying message:', channelId, '| Error:', error);
    }
  }

  private static readonly VOICE_CHANNEL_TYPE = 10;

  private async loadVoiceChannelsWithOccupancy(
    clanId: string
  ): Promise<Array<{ id: string; name: string; userCount: number }>> {
    const clan = await this.client.clans.fetch(clanId);
    await clan.loadChannels();

    const channelEntries = await clan.channels.cache.entries();
    const channels = Array.from(channelEntries).reduce<Array<{ id: string; name: string }>>(
      (acc, [, channel]) => {
        if (channel.channel_type === MezonBotService.VOICE_CHANNEL_TYPE) {
          acc.push({
            id: channel.id ?? '',
            name: channel.name ?? '',
          });
        }

        return acc;
      },
      []
    );

    const res = await clan.listChannelVoiceUsers();
    const channelsVoiceUsers = res?.voice_channel_users ?? [];
    const userCountByChannel = new Map<string, number>();

    for (const voiceUser of channelsVoiceUsers) {
      const channelId = voiceUser.channel_id;
      if (!channelId) {
        continue;
      }
      userCountByChannel.set(channelId, (userCountByChannel.get(channelId) ?? 0) + 1);
    }

    return channels.map((channel) => ({
      ...channel,
      userCount: userCountByChannel.get(channel.id) ?? 0,
    }));
  }

  async getVoiceChannelsByOccupancy(clanId: string) {
    const channels = await this.loadVoiceChannelsWithOccupancy(clanId);
    return [...channels].sort((a, b) => a.userCount - b.userCount);
  }

  async getAvailableVoiceChannels(clanId: string) {
    const channels = await this.getVoiceChannelsByOccupancy(clanId);
    return channels
      .filter((channel) => channel.userCount === 0)
      .map(({ id, name }) => ({ id, name }));
  }

  async pickVoiceRoomForLesson(clanId: string): Promise<{ id: string; name: string } | undefined> {
    const channels = await this.getVoiceChannelsByOccupancy(clanId);
    const best = channels[0];
    return best ? { id: best.id, name: best.name } : undefined;
  }
}
