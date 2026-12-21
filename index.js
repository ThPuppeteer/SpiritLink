require('dotenv').config();
const {
    Client,
    GatewayIntentBits,
    SlashCommandBuilder,
    ChannelType,
    PermissionFlagsBits,
    MessageFlags
} = require('discord.js');
const {
    joinVoiceChannel,
    VoiceConnectionStatus,
    entersState
} = require('@discordjs/voice');

// Vytvoření Discord klienta s potřebnými intenty
const client = new Client({
    intents: [
        GatewayIntentBits.Guilds,
        GatewayIntentBits.GuildVoiceStates
    ]
});

// ID Staff kanálu pro notifikace o potřebném restartu
const STAFF_CHANNEL_ID = process.env.STAFF_CHANNEL_ID;

// ID majitele bota – jediný, kdo může používat /join a /leave
const OWNER_ID = process.env.OWNER_ID || '830153992810135663';

// Dynamická konfigurace za běhu
let currentGuildId = process.env.GUILD_ID;
let currentVoiceChannelId = process.env.VOICE_CHANNEL_ID;

// Stav hlasového připojení
let connection = null;
let reconnectTimeout = null;
let joinTimeout = null;
let isConnecting = false;
let manuallyDisconnected = false;

// Počítač selhání heartbeatu – po 5 selháních za sebou (= 5 minut) pošleme ping
let heartbeatFailCount = 0;

// Ochrana před spamem – ping se pošle jen jednou, dokud se bot úspěšně nepřipojí
let restartPingSent = false;

// Definice slash příkazů
const slashCommands = [
    new SlashCommandBuilder()
        .setName('join')
        .setDescription('Připojí bota do hlasového kanálu a nastaví ho jako výchozí.')
        .addChannelOption(option =>
            option
                .setName('kanal')
                .setDescription('Hlasový kanál, do kterého se má bot připojit (výchozí: váš aktuální kanál).')
                .addChannelTypes(ChannelType.GuildVoice, ChannelType.GuildStageVoice)
                .setRequired(false)
        ),
    new SlashCommandBuilder()
        .setName('leave')
        .setDescription('Odpojí bota z hlasového kanálu a pozastaví automatické připojování.')
].map(cmd => cmd.toJSON());

function isConfiguredId(value, placeholder) {
    return Boolean(value && value !== placeholder);
}

function getVoiceJoinConfig(guild) {
    return {
        channelId: currentVoiceChannelId,
        guildId: guild.id,
        adapterCreator: guild.voiceAdapterCreator,
        selfMute: process.env.SELF_MUTE === 'true',
        selfDeaf: process.env.SELF_DEAF === 'true'
    };
}

function clearReconnectTimeout() {
    if (reconnectTimeout) {
        clearTimeout(reconnectTimeout);
        reconnectTimeout = null;
    }
}

function clearJoinTimeout() {
    if (joinTimeout) {
        clearTimeout(joinTimeout);
        joinTimeout = null;
    }
}

function destroyConnection() {
    clearJoinTimeout();
    if (connection) {
        const oldConn = connection;
        connection = null;
        oldConn.removeAllListeners();
        if (oldConn.state.status !== VoiceConnectionStatus.Destroyed) {
            try {
                oldConn.destroy();
            } catch (err) {
                console.error('[CHYBA] Nepodařilo se korektně ukončit voice connection:', err);
            }
        }
    }
}

// Funkce pro odeslání pingů do Staff kanálu
async function sendRestartPing(reason) {
    if (!STAFF_CHANNEL_ID) {
        console.log('[INFO] STAFF_CHANNEL_ID není nastaven, restart ping přeskočen.');
        return;
    }

    if (restartPingSent) return; // Nespamovat
    restartPingSent = true;
    try {
        const staffChannel = await client.channels.fetch(STAFF_CHANNEL_ID);
        if (staffChannel && staffChannel.isTextBased()) {
            await staffChannel.send(
                `⚠️ **SpiritLink Bot – Potřebuje restart!**\n` +
                `📋 Důvod: **${reason}**\n` +
                `⏰ Čas: <t:${Math.floor(Date.now() / 1000)}:F>\n\n` +
                `Prosím restartujte bota co nejdříve, aby streak pokračoval! 🎯`
            );
            console.log('[STAFF PING] Notifikace o restartu úspěšně odeslána do Staff kanálu.');
        }
    } catch (err) {
        console.error('[CHYBA] Nepodařilo se odeslat ping do Staff kanálu:', err);
    }
}

// Pomocná funkce pro naplánování znovupřipojení
function scheduleReconnect(delayMs, forceRecreate = false) {
    if (manuallyDisconnected) return;
    if (!reconnectTimeout) {
        reconnectTimeout = setTimeout(() => {
            reconnectTimeout = null;
            connectToVoiceChannel({ forceRecreate });
        }, delayMs);
    }
}

function hasVoicePermissions(channel, guild) {
    const me = guild.members.me;
    if (!me) return true;
    const perms = channel.permissionsFor(me);
    if (!perms) return true;
    return perms.has(PermissionFlagsBits.ViewChannel) && perms.has(PermissionFlagsBits.Connect);
}

function attachConnectionListeners(conn, selfMute, selfDeaf) {
    conn.removeAllListeners();

    conn.on(VoiceConnectionStatus.Ready, () => {
        if (conn !== connection) return;
        clearJoinTimeout();
        clearReconnectTimeout();
        // Bot se úspěšně připojil – resetujeme počítač a příznak pingu
        heartbeatFailCount = 0;
        restartPingSent = false;
        console.log(`[INFO] Bot se úspěšně připojil do voice kanálu a nyní AFKuje (Mute: ${selfMute}, Deaf: ${selfDeaf}).`);
    });

    conn.on(VoiceConnectionStatus.Disconnected, async () => {
        if (conn !== connection || manuallyDisconnected) return;
        clearJoinTimeout();
        console.log('[VAROVÁNÍ] Voice connection se odpojilo. Čekám na obnovení spojení...');

        try {
            await Promise.race([
                entersState(conn, VoiceConnectionStatus.Signalling, 5_000),
                entersState(conn, VoiceConnectionStatus.Connecting, 5_000),
            ]);
            // Spojení se automaticky obnovuje (např. změna voice regionu / krátký výpadek)
            console.log('[INFO] Voice connection se automaticky znovu připojuje.');
        } catch {
            if (conn !== connection || manuallyDisconnected) return;

            if (conn.state.status !== VoiceConnectionStatus.Destroyed && conn.rejoinAttempts < 5) {
                console.log(`[INFO] Pokouším se o rejoin (pokus #${conn.rejoinAttempts + 1}/5)...`);
                const rejoined = conn.rejoin({
                    channelId: currentVoiceChannelId,
                    selfMute,
                    selfDeaf
                });
                if (rejoined) return;
            }

            console.log('[VAROVÁNÍ] Rejoin selhal nebo byl překročen limit pokusů. Vytvářím nové voice spojení...');
            destroyConnection();
            scheduleReconnect(3000, true);
        }
    });

    conn.on(VoiceConnectionStatus.Destroyed, () => {
        clearJoinTimeout();
        if (conn === connection) {
            connection = null;
        }
        if (!manuallyDisconnected) {
            console.log('[VAROVÁNÍ] Voice connection bylo ukončeno (Destroyed). Plánuji znovupřipojení...');
            scheduleReconnect(3000, true);
        }
    });

    conn.on('error', (error) => {
        console.error('[CHYBA] Hlasové připojení narazilo na chybu:', error);
    });
}

// Funkce pro připojení do voice kanálu
async function connectToVoiceChannel({ forceRecreate = false } = {}) {
    if (manuallyDisconnected) return;
    if (isConnecting && !forceRecreate) return;

    clearReconnectTimeout();

    const channelId = currentVoiceChannelId;
    const guildId = currentGuildId;

    if (!isConfiguredId(channelId, 'DOPLŇ_ID_VOICE_KANALU') || !isConfiguredId(guildId, 'DOPLŇ_ID_SERVERU')) {
        console.log('[INFO] Hlasový kanál nebo server není nastaven. Připojení přeskočeno.');
        return;
    }

    isConnecting = true;
    try {
        let guild = client.guilds.cache.get(guildId);
        if (!guild) {
            try {
                guild = await client.guilds.fetch(guildId);
            } catch (error) {
                console.error(`[CHYBA] Server s ID ${guildId} nebyl nalezen. Ujistěte se, že bot je na tomto serveru.`);
                return;
            }
        }

        let channel = guild.channels.cache.get(channelId);
        if (!channel) {
            try {
                channel = await guild.channels.fetch(channelId);
            } catch (error) {
                console.error(`[CHYBA] Voice kanál s ID ${channelId} nebyl nalezen na serveru.`);
                return;
            }
        }

        if (!channel || !channel.isVoiceBased()) {
            console.error(`[CHYBA] Kanál s ID ${channelId} není hlasový kanál.`);
            return;
        }

        if (!hasVoicePermissions(channel, guild)) {
            console.error(`[CHYBA] Bot nemá oprávnění ViewChannel nebo Connect pro kanál ${channel.name} (${channel.id}).`);
            return;
        }

        const botVoiceState = guild.members.me?.voice;
        if (
            !forceRecreate &&
            connection &&
            connection.state.status === VoiceConnectionStatus.Ready &&
            connection.joinConfig.channelId === channel.id &&
            botVoiceState?.channelId === channel.id
        ) {
            console.log('[INFO] Bot už je ve správném voice kanálu a je připraven. Znovu se nepřipojuji.');
            return;
        }

        if (manuallyDisconnected) return;

        if (
            forceRecreate ||
            !connection ||
            connection.state.status === VoiceConnectionStatus.Destroyed ||
            connection.joinConfig.channelId !== channel.id ||
            connection.joinConfig.guildId !== guild.id
        ) {
            destroyConnection();
        }

        console.log(`[INFO] Připojuji se do voice kanálu: ${channel.name} (${channel.id})...`);

        const joinConfig = getVoiceJoinConfig(guild);
        connection = joinVoiceChannel(joinConfig);
        attachConnectionListeners(connection, joinConfig.selfMute, joinConfig.selfDeaf);

        // Pokud se bot do 15 sekund nepřipojí, zničíme zaseklé spojení a zkusíme to znovu
        clearJoinTimeout();
        joinTimeout = setTimeout(() => {
            if (!manuallyDisconnected && connection && connection.state.status !== VoiceConnectionStatus.Ready) {
                console.log('[VAROVÁNÍ] Připojení do voice kanálu trvá příliš dlouho. Resetuji a zkouším znovu...');
                destroyConnection();
                scheduleReconnect(3000, true);
            }
        }, 15_000);
    } catch (error) {
        console.error('[CHYBA] Nepodařilo se inicializovat připojení do voice kanálu:', error);
        scheduleReconnect(10_000, true);
    } finally {
        isConnecting = false;
    }
}

// Registrace slash příkazů (/join, /leave)
async function registerSlashCommands() {
    try {
        if (isConfiguredId(currentGuildId, 'DOPLŇ_ID_SERVERU')) {
            const guild = client.guilds.cache.get(currentGuildId) || await client.guilds.fetch(currentGuildId);
            if (guild) {
                await guild.commands.set(slashCommands);
                console.log(`[INFO] Slash příkazy (/join, /leave) zaregistrovány na serveru ${guild.name} (${guild.id}).`);
                return;
            }
        }
    } catch (err) {
        console.warn('[VAROVÁNÍ] Nepodařilo se zaregistrovat příkazy na konkrétním serveru, zkouším globální registraci:', err.message);
    }

    try {
        await client.application.commands.set(slashCommands);
        console.log('[INFO] Slash příkazy (/join, /leave) zaregistrovány globálně.');
    } catch (err) {
        console.error('[CHYBA] Nepodařilo se zaregistrovat slash příkazy:', err);
    }
}

// Zpracování slash příkazů
client.on('interactionCreate', async (interaction) => {
    if (!interaction.isChatInputCommand()) return;

    if (interaction.user.id !== OWNER_ID) {
        await interaction.reply({
            content: 'Tento příkaz může použít pouze majitel bota.',
            flags: MessageFlags.Ephemeral
        });
        return;
    }

    if (interaction.commandName === 'join') {
        if (!interaction.guild) {
            await interaction.reply({
                content: 'Tento příkaz lze použít pouze na serveru.',
                flags: MessageFlags.Ephemeral
            });
            return;
        }

        const targetChannel = interaction.options.getChannel('kanal') || interaction.member?.voice?.channel;
        if (!targetChannel || !targetChannel.isVoiceBased()) {
            await interaction.reply({
                content: 'Zadej hlasový kanál nebo se nejprve připoj do nějakého voice kanálu.',
                flags: MessageFlags.Ephemeral
            });
            return;
        }

        if (!hasVoicePermissions(targetChannel, interaction.guild)) {
            await interaction.reply({
                content: `Nemám oprávnění zobrazit nebo se připojit do kanálu **${targetChannel.name}**.`,
                flags: MessageFlags.Ephemeral
            });
            return;
        }

        await interaction.deferReply({ flags: MessageFlags.Ephemeral });

        manuallyDisconnected = false;
        currentGuildId = interaction.guildId;
        currentVoiceChannelId = targetChannel.id;
        heartbeatFailCount = 0;
        restartPingSent = false;

        await connectToVoiceChannel({ forceRecreate: true });

        await interaction.editReply({
            content: `Připojuji se do kanálu **${targetChannel.name}** a nastavuji ho jako výchozí.`
        });
        return;
    }

    if (interaction.commandName === 'leave') {
        manuallyDisconnected = true;
        clearReconnectTimeout();
        clearJoinTimeout();
        heartbeatFailCount = 0;
        destroyConnection();

        await interaction.reply({
            content: 'Odpojil jsem se z hlasového kanálu. Automatické připojování je pozastaveno do dalšího použití `/join`.',
            flags: MessageFlags.Ephemeral
        });
    }
});

// Událost spuštění bota
// Poznámka: 'ready' bylo přejmenováno na 'clientReady' v discord.js v14
client.once('clientReady', async () => {
    console.log(`[INFO] Bot ${client.user.tag} je online a připraven!`);

    await registerSlashCommands();
    connectToVoiceChannel();

    // 25denní připomínka restartu – implementována jako hodinová kontrola,
    // protože 25 dní v ms (2 160 000 000) přesahuje limit Node.js pro setInterval
    // (~24.8 dní = 2 147 483 647 ms) a způsobuje okamžité opakované spouštění.
    const BOT_START_TIME = Date.now();
    const TWENTY_FIVE_DAYS_MS = 25 * 24 * 60 * 60 * 1000;
    let reminderSent = false;

    setInterval(() => {
        if (!reminderSent && (Date.now() - BOT_START_TIME) >= TWENTY_FIVE_DAYS_MS) {
            reminderSent = true;
            console.log('[INFO] Odesílám 25denní připomínku restartu do Staff kanálu...');
            sendRestartPing('Uplynulo 25 dní od posledního spuštění. Restartujte bota PŘED 30denním limitem Discord session, aby streak zůstal v pořádku! 🔁');
        }
    }, 60 * 60 * 1000); // Kontrola každou hodinu
});

// Sledujeme změny hlasového stavu, abychom bota vrátili do kanálu, pokud ho někdo odpojí nebo přesune
client.on('voiceStateUpdate', (oldState, newState) => {
    if (manuallyDisconnected) return;
    if (newState.id !== client.user?.id) return;

    const targetChannelId = currentVoiceChannelId;
    if (targetChannelId && newState.channelId !== targetChannelId) {
        console.log(`[VAROVÁNÍ] Bot byl přesunut nebo odpojen z cílového kanálu (nyní je v: ${newState.channelId || 'žádném'}). Plánuji obnovení voice.`);
        scheduleReconnect(1500);
    }
});

// Po obnovení gateway shardu zkontrolujeme voice spojení
client.on('shardResume', () => {
    if (!manuallyDisconnected) {
        console.log('[INFO] Shard byl obnoven, kontroluji voice spojení...');
        scheduleReconnect(3000);
    }
});

client.on('shardReady', () => {
    if (!manuallyDisconnected) {
        console.log('[INFO] Shard je připraven, kontroluji voice spojení...');
        scheduleReconnect(3000);
    }
});

// Hlídací pes (Heartbeat) - každou minutu zkontroluje stav hlasového připojení
setInterval(() => {
    if (!client.isReady()) return;

    if (manuallyDisconnected) {
        heartbeatFailCount = 0;
        return;
    }

    const guildId = currentGuildId;
    const channelId = currentVoiceChannelId;
    if (!isConfiguredId(guildId, 'DOPLŇ_ID_SERVERU') || !isConfiguredId(channelId, 'DOPLŇ_ID_VOICE_KANALU')) return;

    const guild = client.guilds.cache.get(guildId);
    const botVoiceChannelId = guild?.members.me?.voice?.channelId;
    const isConnectionReady = Boolean(connection && connection.state.status === VoiceConnectionStatus.Ready);
    const isInTargetChannel = botVoiceChannelId === channelId;

    if (!isConnectionReady || !isInTargetChannel) {
        heartbeatFailCount++;
        const forceRecreate = heartbeatFailCount >= 3;
        console.log(
            `[HEARTBEAT] [VAROVÁNÍ] Voice není v pořádku (Ready: ${isConnectionReady}, Kanál: ${botVoiceChannelId || 'žádný'}, selhání #${heartbeatFailCount}). ` +
            `Znovu se připojuji (forceRecreate: ${forceRecreate})...`
        );
        connectToVoiceChannel({ forceRecreate });

        // Po 5 selháních za sebou (5 minut) pošleme ping do Staffu
        if (heartbeatFailCount >= 5) {
            sendRestartPing(`Bot se nemůže připojit do voice kanálu již ${heartbeatFailCount} minut.`);
        }
    } else {
        heartbeatFailCount = 0;
    }
}, 60_000);

// Korektní ukončení procesu (pro hosting / PM2 / Docker)
function gracefulShutdown(signal) {
    console.log(`[INFO] Přijat signál ${signal}, korektně ukončuji bota...`);
    manuallyDisconnected = true;
    clearReconnectTimeout();
    clearJoinTimeout();
    destroyConnection();
    client.destroy();
    process.exit(0);
}

process.on('SIGINT', () => gracefulShutdown('SIGINT'));
process.on('SIGTERM', () => gracefulShutdown('SIGTERM'));

// Ošetření neobsloužených slibů a chyb
process.on('unhandledRejection', (reason, promise) => {
    console.error('[CHYBA] Neobsloužený slib:', promise, 'důvod:', reason);
});

process.on('uncaughtException', (error) => {
    console.error('[CHYBA] Nezachycená výjimka:', error);
});

// Přihlášení bota
if (!process.env.DISCORD_TOKEN || process.env.DISCORD_TOKEN === 'VAŠ_BOT_TOKEN_ZDE') {
    console.error('[KONFIGURACE] [CHYBA] Není vyplněn DISCORD_TOKEN v souboru .env!');
    process.exit(1);
}

if (!process.env.GUILD_ID || !process.env.VOICE_CHANNEL_ID) {
    console.error('[KONFIGURACE] [CHYBA] Chybí jedna nebo více povinných hodnot v souboru .env (GUILD_ID, VOICE_CHANNEL_ID).');
    process.exit(1);
}

if (!process.env.STAFF_CHANNEL_ID) {
    console.log('[KONFIGURACE] STAFF_CHANNEL_ID není nastavený. Restart pingy budou přeskočeny.');
}

client.login(process.env.DISCORD_TOKEN).catch(err => {
    console.error('[CHYBA] Nepodařilo se přihlásit bota k Discord API. Zkontrolujte token v .env.', err);
});
