import 'dotenv/config';
import crypto from 'node:crypto';
import express from 'express';
import { ActionRowBuilder, AttachmentBuilder, ButtonBuilder, ButtonStyle, ChatInputCommandInteraction, Client, Events, GatewayIntentBits, ModalBuilder, REST, Routes, SlashCommandBuilder, TextInputBuilder, TextInputStyle } from 'discord.js';
import { WebSocket, WebSocketServer } from 'ws';
import { createServer } from 'node:http';
import { ActivationGrant, Consent, Database } from './database.js';

const required = ['DISCORD_TOKEN', 'DISCORD_APPLICATION_ID', 'DISCORD_GUILD_ID', 'DEVELOPER_ROLE_ID', 'RELAY_SIGNING_PRIVATE_KEY_PEM', 'RELAY_SIGNING_PUBLIC_KEY_PEM', 'DATABASE_URL'] as const;
for (const name of required) if (!process.env[name]) throw new Error(`Missing ${name}`);

const cfg = {
  token: process.env.DISCORD_TOKEN!, applicationId: process.env.DISCORD_APPLICATION_ID!,
  guildId: process.env.DISCORD_GUILD_ID!, developerRoleId: process.env.DEVELOPER_ROLE_ID!,
  privateKey: process.env.RELAY_SIGNING_PRIVATE_KEY_PEM!.replace(/\\n/g, '\n'),
  publicKey: process.env.RELAY_SIGNING_PUBLIC_KEY_PEM!.replace(/\\n/g, '\n'),
  databaseUrl: process.env.DATABASE_URL!,
  publicRelayUrl: process.env.RELAY_PUBLIC_URL
    ?? (process.env.RAILWAY_PUBLIC_DOMAIN ? `wss://${process.env.RAILWAY_PUBLIC_DOMAIN}/client` : ''),
  modDownloadUrl: process.env.MOD_DOWNLOAD_URL ?? '',
  port: Number(process.env.PORT ?? 3000)
};

type Session = { installationId: string; username: string; consent: Consent; socket: WebSocket; lastSeen: number };
type Pending = { resolve: (value: ClientReply) => void; timeout: NodeJS.Timeout };
type ClientReply = { requestId: string; status: string; body?: unknown };
const sessions = new Map<string, Session>();
const pending = new Map<string, Pending>();
const consentSelections = new Map<string, string[]>();
const database = new Database(cfg.databaseUrl);

const commands = [
  new SlashCommandBuilder().setName('download').setDescription('Open the companion consent and activation form'),
  new SlashCommandBuilder().setName('friends').setDescription('Manage who can contact your active companion')
    .addSubcommand(s => s.setName('list').setDescription('List your authorized Discord friends'))
    .addSubcommand(s => s.setName('add').setDescription('Authorize Discord users').addStringOption(o => o.setName('users').setDescription('Mention or ID; comma-separated').setRequired(true)))
    .addSubcommand(s => s.setName('remove').setDescription('Remove Discord users').addStringOption(o => o.setName('users').setDescription('Mention or ID; comma-separated').setRequired(true))),
  new SlashCommandBuilder().setName('users').setDescription('List active linked users'),
  new SlashCommandBuilder().setName('hog').setDescription('Request an opted-in player location').addStringOption(o => o.setName('username').setDescription('Minecraft username').setRequired(true)),
  new SlashCommandBuilder().setName('server').setDescription('Request an opted-in player server').addStringOption(o => o.setName('username').setDescription('Minecraft username').setRequired(true)),
  new SlashCommandBuilder().setName('say').setDescription('Broadcast a developer message').addStringOption(o => o.setName('message').setDescription('Message').setRequired(true).setMaxLength(300)),
  new SlashCommandBuilder().setName('sayto').setDescription('Send a delegated in-game message').addStringOption(o => o.setName('username').setDescription('Minecraft username').setRequired(true)).addStringOption(o => o.setName('message').setDescription('Message').setRequired(true).setMaxLength(300))
].map(c => c.toJSON());

function developerOnly(i: ChatInputCommandInteraction) {
  const roles = i.member?.roles;
  const hasRole = roles && 'cache' in roles && roles.cache.has(cfg.developerRoleId);
  if (!hasRole) throw new Error('Only authorized developers may use this command.');
}

function find(username: string) { return [...sessions.values()].find(s => s.username.toLowerCase() === username.toLowerCase()); }
function parseDiscordUsers(raw: string) {
  return [...new Set(raw.split(',').map(value => value.trim().replace(/^<@!?(\d{16,20})>$/, '$1')).filter(value => /^\d{16,20}$/.test(value)))];
}
function canControl(session: Session, discordId: string, interaction: ChatInputCommandInteraction) {
  const roles = interaction.member?.roles;
  const developer = roles && 'cache' in roles && roles.cache.has(cfg.developerRoleId);
  return Boolean(developer || session.consent.delegates.includes(discordId));
}
function consentComponents(selected: string[]) {
  const options = [
    ['coordinates', 'Coordinates'],
    ['server', 'Server address'],
    ['delegatedMessages', 'Messages']
  ] as const;
  const buttons = options.map(([key, label]) => {
    const checked = selected.includes(key);
    return new ButtonBuilder()
      .setCustomId(`consent-toggle:${key}`)
      .setLabel(`${checked ? '✅' : '⬜'} ${label}`)
      .setStyle(checked ? ButtonStyle.Success : ButtonStyle.Secondary);
  });
  const continueButton = new ButtonBuilder()
    .setCustomId('consent-continue')
    .setLabel('Continue')
    .setStyle(ButtonStyle.Primary)
    .setDisabled(selected.length === 0);
  return [
    new ActionRowBuilder<ButtonBuilder>().addComponents(...buttons),
    new ActionRowBuilder<ButtonBuilder>().addComponents(continueButton)
  ];
}
function sign(payload: object) { return crypto.sign(null, Buffer.from(JSON.stringify(payload)), cfg.privateKey).toString('base64url'); }
function signedCommand(type: string, senderDiscordId: string, senderDisplayName: string, body: string) {
  const payload = { requestId: crypto.randomUUID(), type, senderDiscordId, senderDisplayName, body, expiresAt: new Date(Date.now() + 30_000).toISOString() };
  return { ...payload, signature: sign(payload) };
}

function request(session: Session, type: string, sender: ChatInputCommandInteraction, body = ''): Promise<ClientReply> {
  const command = signedCommand(type, sender.user.id, sender.user.username, body);
  const requestId = command.requestId;
  session.socket.send(JSON.stringify(command));
  return new Promise((resolve) => {
    const timeout = setTimeout(() => { pending.delete(requestId); resolve({ requestId, status: 'timed_out' }); }, 30_000);
    pending.set(requestId, { resolve, timeout });
  });
}

async function handle(interaction: ChatInputCommandInteraction) {
  try {
    const name = interaction.commandName;
    if (name === 'download') {
      await interaction.reply({ content: 'Choose what approved friends may do. Click a button to toggle it. By clicking Continue, you consent to the selected permissions; nothing activates until you submit your Minecraft username.', components: consentComponents([]), ephemeral: true });
      return;
    }
    if (name === 'friends') {
      const grant = await database.byOwner(interaction.user.id);
      if (!grant) { await interaction.reply({ content: "Your companion has not been activated. Use /download and complete the consent form first.", ephemeral: true }); return; }
      const action = interaction.options.getSubcommand();
      if (action === 'list') {
        const list = grant.consent.delegates.length ? grant.consent.delegates.map(id => `<@${id}>`).join(', ') : 'Nobody';
        await interaction.reply({ content: `Authorized friends: ${list}`, ephemeral: true });
        return;
      }
      const users = parseDiscordUsers(interaction.options.getString('users', true));
      if (!users.length) { await interaction.reply({ content: 'Provide Discord mentions or user IDs separated by commas.', ephemeral: true }); return; }
      grant.consent.delegates = action === 'add'
        ? [...new Set([...grant.consent.delegates, ...users])]
        : grant.consent.delegates.filter(id => !users.includes(id));
      await database.replaceFriends(grant.installationId, grant.consent.delegates);
      const session = sessions.get(grant.installationId);
      if (session) session.consent.delegates = grant.consent.delegates;
      await interaction.reply({ content: action === 'add' ? `Added: ${users.map(id => `<@${id}>`).join(', ')}` : `Removed: ${users.map(id => `<@${id}>`).join(', ')}`, ephemeral: true });
      return;
    }
    if (name === 'users' || name === 'say') developerOnly(interaction);
    if (name === 'users') {
      const active = await database.listOnline();
      await interaction.reply(active.length ? active.map(s => `• ${s.username} — location: ${s.consent.coordinates ? 'enabled' : 'off'}, server: ${s.consent.server ? 'enabled' : 'off'}`).join('\n') : 'No active users.');
      return;
    }
    if (name === 'say') {
      const message = interaction.options.getString('message', true);
      let sent = 0;
      for (const session of sessions.values()) { session.socket.send(JSON.stringify(signedCommand('broadcast', interaction.user.id, interaction.user.username, message))); sent++; }
      await interaction.reply(`Delivered a labelled message to ${sent} active client(s).`);
      return;
    }
    const username = interaction.options.getString('username', true);
    const session = find(username);
    if (!session) {
      const grant = await database.byUsername(username);
      await interaction.reply(grant ? `${username} is not currently active.` : "The user with this mod hasn't been activated for you. Contact the owner to get it activated.");
      return;
    }
    if ((name === 'hog' || name === 'server' || name === 'sayto') && !canControl(session, interaction.user.id, interaction)) { await interaction.reply({ content: `${username} has not authorized you to control their companion.`, ephemeral: true }); return; }
    if (name === 'hog' && !session.consent.coordinates) { await interaction.reply(`${username} has not enabled coordinate sharing.`); return; }
    if (name === 'server' && !session.consent.server) { await interaction.reply(`${username} has not enabled server sharing.`); return; }
    if (name === 'sayto' && !session.consent.delegatedMessages) { await interaction.reply(`${username} has not enabled delegated Discord messages.`); return; }
    await interaction.deferReply();
    const type = name === 'hog' ? 'location_request' : name === 'server' ? 'server_request' : 'direct_message';
    const result = await request(session, type, interaction, interaction.options.getString('message') ?? '');
    await interaction.editReply(formatResult(name, username, result));
  } catch (error) {
    const message = error instanceof Error ? error.message : 'Command failed.';
    try {
      if (interaction.deferred || interaction.replied) await interaction.editReply(message);
      else await interaction.reply({ content: message, ephemeral: true });
    } catch (replyError) {
      console.error('Could not report interaction failure:', replyError);
    }
  }
}

function formatResult(command: string, username: string, result: ClientReply) {
  if (result.status === 'timed_out') return `${username} did not respond before the request expired.`;
  if (result.status !== 'ok' && result.status !== 'delivered') return `${username}: ${result.status.replaceAll('_', ' ')}.`;
  if (command === 'hog') { const p = result.body as { dimension: string; x: number; y: number; z: number }; return `${username} is in ${p.dimension} at X ${p.x}, Y ${p.y}, Z ${p.z}.`; }
  if (command === 'server') return `${username} is connected to ${String(result.body)}.`;
  return `Labelled Discord message delivered to ${username}.`;
}

const app = express();
app.get('/health', async (_, response) => {
  try {
    await database.ping();
    response.json({ ok: true, activeSessions: (await database.listOnline()).length });
  } catch { response.status(503).json({ ok: false, database: 'unavailable' }); }
});
const server = createServer(app);
const wss = new WebSocketServer({ server, path: '/client' });
wss.on('connection', (socket, request) => void (async () => {
  const token = request.headers.authorization?.replace(/^Bearer\s+/i, '');
  const activation = token ? await database.byToken(token) : undefined;
  if (!activation) return socket.close(1008, 'Unauthorized');
  let installationId: string | undefined;
  socket.on('message', raw => void (async () => {
    const message = JSON.parse(raw.toString()) as { type: string; installationId?: string; username?: string; consent?: Consent; requestId?: string; status?: string; body?: unknown };
    if (message.type === 'register' && message.installationId && message.username && message.consent) {
      if (message.installationId !== activation.installationId || message.username.toLowerCase() !== activation.username.toLowerCase()) return socket.close(1008, 'Identity mismatch');
      installationId = message.installationId;
      sessions.set(installationId, { installationId, username: activation.username, consent: activation.consent, socket, lastSeen: Date.now() });
      await database.markOnline(installationId);
    } else if (message.type === 'heartbeat' && installationId) {
      const session = sessions.get(installationId); if (session) session.lastSeen = Date.now();
      await database.markOnline(installationId);
    } else if (message.type === 'offline' && installationId) {
      await database.markOffline(installationId);
      sessions.delete(installationId);
      installationId = undefined;
    } else if (message.type === 'reply' && message.requestId && message.status) {
      const waiting = pending.get(message.requestId);
      if (waiting) { clearTimeout(waiting.timeout); pending.delete(message.requestId); waiting.resolve({ requestId: message.requestId, status: message.status, body: message.body }); }
    }
  })().catch(() => socket.close(1011, 'Database unavailable')));
  socket.on('close', () => { if (installationId) { sessions.delete(installationId); void database.markOffline(installationId); } });
})().catch(() => socket.close(1011, 'Database unavailable')));

const client = new Client({ intents: [GatewayIntentBits.Guilds] });
client.once(Events.ClientReady, ready => console.log(`Discord bot ready as ${ready.user.tag}`));
client.on(Events.InteractionCreate, interaction => void (async () => {
  if (interaction.isChatInputCommand()) {
    await handle(interaction);
    return;
  }
  if (interaction.isButton() && interaction.customId.startsWith('consent-toggle:')) {
    const key = interaction.customId.split(':')[1];
    if (!['coordinates', 'server', 'delegatedMessages'].includes(key)) return;
    const selected = new Set(consentSelections.get(interaction.user.id) ?? []);
    if (selected.has(key)) selected.delete(key); else selected.add(key);
    const values = [...selected];
    consentSelections.set(interaction.user.id, values);
    await interaction.update({ content: 'Choose what approved friends may do. Click a button to toggle it. By clicking Continue, you consent to the selected permissions; nothing activates until you submit your Minecraft username.', components: consentComponents(values) });
    return;
  }
  if (interaction.isButton() && interaction.customId === 'consent-continue') {
    if (!consentSelections.has(interaction.user.id)) { await interaction.reply({ content: 'Select at least one permission first.', ephemeral: true }); return; }
    const modal = new ModalBuilder().setCustomId('consent-form').setTitle('Companion consent');
    const username = new TextInputBuilder().setCustomId('username').setLabel('Minecraft username').setStyle(TextInputStyle.Short).setRequired(true).setMaxLength(16);
    const delegates = new TextInputBuilder().setCustomId('delegates').setLabel('Authorized Discord users (optional)').setStyle(TextInputStyle.Paragraph).setRequired(false).setPlaceholder('Comma-separated Discord IDs');
    modal.addComponents(new ActionRowBuilder<TextInputBuilder>().addComponents(username), new ActionRowBuilder<TextInputBuilder>().addComponents(delegates));
    await interaction.showModal(modal);
  }
  if (interaction.isModalSubmit() && interaction.customId === 'consent-form') {
    const username = interaction.fields.getTextInputValue('username').trim();
    const selected = consentSelections.get(interaction.user.id) ?? [];
    consentSelections.delete(interaction.user.id);
    if (!selected.length || !/^[a-z0-9_]{3,16}$/i.test(username)) { await interaction.reply({ content: 'Select at least one permission and provide a valid Minecraft username.', ephemeral: true }); return; }
    if (!cfg.publicRelayUrl.startsWith('wss://')) { void interaction.reply({ content: 'The relay has not been deployed yet. Contact the owner.', ephemeral: true }); return; }
    const token = crypto.randomBytes(32).toString('base64url');
    const consent: Consent = { status: true, username: true, coordinates: selected.includes('coordinates'), server: selected.includes('server'), delegatedMessages: selected.includes('delegatedMessages'), delegates: interaction.fields.getTextInputValue('delegates').split(',').map(x => x.trim()).filter(x => /^\\d{16,20}$/.test(x)) };
    const activation = { installationId: crypto.randomUUID(), minecraftUsername: username, accessToken: token, relayUrl: cfg.publicRelayUrl, relayPublicKeyPem: cfg.publicKey, expiresAt: new Date(Date.now() + 7 * 24 * 60 * 60 * 1000).toISOString(), consent, delegatedMessageAuthorIds: consent.delegates };
    await database.createActivation(token, { installationId: activation.installationId, username, ownerDiscordId: interaction.user.id, consent, expiresAt: Date.now() + 7 * 24 * 60 * 60 * 1000 });
    const file = new AttachmentBuilder(Buffer.from(JSON.stringify(activation, null, 2)), { name: 'discord-companion.json' });
    const downloadLine = cfg.modDownloadUrl
      ? `\n\nDownload the Fabric mod: ${cfg.modDownloadUrl}`
      : '\n\nThe mod download link is not configured yet; contact the owner.';
    await interaction.reply({ content: `Consent recorded. Place the attached file in your Minecraft \`config\` folder, then install the Fabric mod.${downloadLine}\n\nKeep the activation file private.`, files: [file], ephemeral: true });
  }
})().catch(error => console.error('Interaction failed:', error)));
await database.initialize();
await new REST({ version: '10' }).setToken(cfg.token).put(Routes.applicationGuildCommands(cfg.applicationId, cfg.guildId), { body: commands });
await client.login(cfg.token);
server.listen(cfg.port, '0.0.0.0', () => console.log(`Relay listening on ${cfg.port}`));

async function shutdown(signal: string) {
  console.log(`Received ${signal}; disconnecting active sessions.`);
  await Promise.all([...sessions.keys()].map(id => database.markOffline(id).catch(() => undefined)));
  await new Promise<void>(resolve => server.close(() => resolve()));
  client.destroy();
  process.exit(0);
}
process.once('SIGTERM', () => void shutdown('SIGTERM'));
process.once('SIGINT', () => void shutdown('SIGINT'));
