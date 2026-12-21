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

// Konfigurace z .env
const STAFF_CHANNEL_ID = process.env.STAFF_CHANNEL_ID;
const OWNER_ID = process.env.OWNER_ID || '830153992810135663';
const BACKUP_DISCORD_TOKEN = process.env.BACKUP_DISCORD_TOKEN;
const HANDOVER_OVERLAP_MS = Number(process.env.HANDOVER_OVERLAP_MS) || 15_000;

function isConfiguredSecret(value, placeholder) {
    return Boolean(value && value !== placeholder);
}

const hasBackupBot = isConfiguredSecret(BACKUP_DISCORD_TOKEN, 'VAS_BACKUP_BOT_TOKEN_ZDE');

// Vytvoření hlavního a volitelného backup Discord klienta
const primaryClient = new Client({
    intents: [
        GatewayIntentBits.Guilds,
        GatewayIntentBits.GuildVoiceStates
    ]
});

const backupClient = hasBackupBot
    ? new Client({
        intents: [
            GatewayIntentBits.Guilds,
            GatewayIntentBits.GuildVoiceStates
        ]
    })
    : null;

// Oddělený stav pro každého bota (vlastní group je nutný pro 2 voice spojení na jednom serveru)
const primaryState = {
    name: 'PRIMARY',
    group: 'primary',
    client: primaryClient,
    connection: null,
    joinTimeout: null,
    isConnecting: false
};

const backupState = {
    name: 'BACKUP',
    group: 'backup',
    client: backupClient,
    connection: null,
    joinTimeout: null,
    isConnecting: false
};

// Dynamická konfigurace za běhu
let currentGuildId = process.env.GUILD_ID;
let currentVoiceChannelId = process.env.VOICE_CHANNEL_ID;

// Sdílené příznaky a časovače
let manuallyDisconnected = false;
let primaryReconnectTimeout = null;
let backupReleaseTimeout = null;
let handoverInProgress = false;

// Počítač selhání heartbeatu – po 5 selháních za sebou (= 5 minut) pošleme ping
let heartbeatFailCount = 0;

// Ochrana před spamem – ping se pošle jen jednou, dokud se hlavní bot úspěšně nepřipojí
let restartPingSent = false;

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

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
        .setDescription('Odpojí oba boty z hlasového kanálu a pozastaví automatické připojování.')
].map(cmd => cmd.toJSON());

function isConfiguredId(value, placeholder) {
    return Boolean(value && value !== placeholder);
}

function getVoiceJoinConfig(guild, group) {
    return {
        channelId: currentVoiceChannelId,
        guildId: guild.id,
        adapterCreator: guild.voiceAdapterCreator,
        group,
        selfMute: process.env.SELF_MUTE === 'true',
        selfDeaf: process.env.SELF_DEAF === 'true'
    };
}

function clearPrimaryReconnectTimeout() {
    if (primaryReconnectTimeout) {
        clearTimeout(primaryReconnectTimeout);
        primaryReconnectTimeout = null;
    }
}

function clearBackupReleaseTimeout() {
    if (backupReleaseTimeout) {
        clearTimeout(backupReleaseTimeout);
        backupReleaseTimeout = null;
    }
}

function clearBotJoinTimeout(botState) {
    if (botState.joinTimeout) {
        clearTimeout(botState.joinTimeout);
        botState.joinTimeout = null;
    }
}

function destroyBotConnection(botState) {
    clearBotJoinTimeout(botState);
    if (botState.connection) {
        const oldConn = botState.connection;
        botState.connection = null;
        oldConn.removeAllListeners();
        if (oldConn.state.status !== VoiceConnectionStatus.Destroyed) {
            try {
                oldConn.destroy();
            } catch (err) {
                console.error(`[${botState.name}] [CHYBA] Nepodařilo se korektně ukončit voice connection:`, err);
            }
        }
    }
}

function hasVoicePermissions(channel, guild) {
    const me = guild.members.me;
    if (!me) return true;
    const perms = channel.permissionsFor(me);
    if (!perms) return true;
    return perms.has(PermissionFlagsBits.ViewChannel) && perms.has(PermissionFlagsBits.Connect);
}

function isBotReadyInTargetChannel(botState) {
    if (!botState.client || !botState.client.isReady()) return false;
    if (!botState.connection || botState.connection.state.status !== VoiceConnectionStatus.Ready) return false;
    if (botState.connection.joinConfig.channelId !== currentVoiceChannelId) return false;

    const guild = botState.client.guilds.cache.get(currentGuildId);
    const botVoiceChannelId = guild?.members.me?.voice?.channelId;
    return botVoiceChannelId === currentVoiceChannelId;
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
        const staffChannel = await primaryClient.channels.fetch(STAFF_CHANNEL_ID);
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

// Naplánování znovupřipojení hlavního bota
function schedulePrimaryReconnect(delayMs, forceRecreate = false) {
    if (manuallyDisconnected) return;
    if (!primaryReconnectTimeout) {
        primaryReconnectTimeout = setTimeout(() => {
            primaryReconnectTimeout = null;
            if (forceRecreate) {
                performSeamlessPrimaryRefresh(`scheduled reconnect after ${delayMs}ms`);
            } else {
                connectBotToVoice(primaryState, { forceRecreate: false });
            }
        }, delayMs);
    }
}

// Aktivace backup bota (okamžitě nastoupí do voice kanálu a zůstane tam)
async function ensureBackupActive(reason) {
    if (!backupClient || !backupClient.isReady() || manuallyDisconnected) {
        return false;
    }

    clearBackupReleaseTimeout();

    if (isBotReadyInTargetChannel(backupState)) {
        return true;
    }

    console.log(`[BACKUP] Aktivuji backup bota (${reason})...`);
    return connectBotToVoice(backupState, { forceRecreate: false, waitForReadyMs: 15_000 });
}

// Odložení odpojení backup bota o HANDOVER_OVERLAP_MS (výchozí 15 s) po návratu hlavního bota
function scheduleBackupRelease(reason) {
    if (!backupState.connection) return;

    clearBackupReleaseTimeout();
    console.log(
        `[HANDOVER] Hlavní bot je zpět (${reason}). Backup zůstane v kanálu ještě ${HANDOVER_OVERLAP_MS / 1000}s kvůli překryvu...`
    );

    backupReleaseTimeout = setTimeout(() => {
        backupReleaseTimeout = null;
        if (isBotReadyInTargetChannel(primaryState) && !handoverInProgress && !manuallyDisconnected) {
            console.log('[BACKUP] Překryv dokončen, backup se odpojuje do pohotovosti.');
            destroyBotConnection(backupState);
        } else {
            console.log('[BACKUP] Hlavní bot není stabilní (nebo probíhá handover), backup zůstává v kanálu.');
        }
    }, HANDOVER_OVERLAP_MS);
}

// Bezvýpadkový restart spojení hlavního bota: nejdřív nastoupí backup, 15 s běží oba, pak se hlavní přepojí
async function performSeamlessPrimaryRefresh(reason) {
    if (handoverInProgress || manuallyDisconnected) return;
    handoverInProgress = true;

    try {
        const backupReady = await ensureBackupActive(`plánovaný handover: ${reason}`);
        if (backupReady) {
            console.log(
                `[HANDOVER] Backup je připraven v kanálu. Čekám ${HANDOVER_OVERLAP_MS / 1000}s překryv před odpojením hlavního bota...`
            );
            await sleep(HANDOVER_OVERLAP_MS);
        } else if (backupClient) {
            console.log('[HANDOVER] [VAROVÁNÍ] Backup bota se nepodařilo připravit včas. Pokračuji v obnově hlavního bota.');
        }

        if (manuallyDisconnected) return;

        destroyBotConnection(primaryState);
        const primaryReady = await connectBotToVoice(primaryState, { forceRecreate: true, waitForReadyMs: 15_000 });

        if (primaryReady && backupState.connection) {
            scheduleBackupRelease('seamless refresh dokončen');
        }
    } finally {
        handoverInProgress = false;
    }
}

function attachBotListeners(botState, selfMute, selfDeaf) {
    const conn = botState.connection;
    if (!conn) return;

    conn.removeAllListeners();

    conn.on(VoiceConnectionStatus.Ready, () => {
        if (conn !== botState.connection) return;
        clearBotJoinTimeout(botState);

        if (botState === primaryState) {
            clearPrimaryReconnectTimeout();
            heartbeatFailCount = 0;
            restartPingSent = false;
            console.log(`[PRIMARY] Úspěšně připojen do voice kanálu a AFKuje (Mute: ${selfMute}, Deaf: ${selfDeaf}).`);
            if (backupState.connection && !handoverInProgress) {
                scheduleBackupRelease('PRIMARY Ready');
            }
        } else {
            console.log(`[BACKUP] Úspěšně připojen do voice kanálu a drží záložní pozici (Mute: ${selfMute}, Deaf: ${selfDeaf}).`);
        }
    });

    conn.on(VoiceConnectionStatus.Disconnected, async () => {
        if (conn !== botState.connection || manuallyDisconnected) return;
        clearBotJoinTimeout(botState);

        if (botState === primaryState) {
            console.log('[PRIMARY] [VAROVÁNÍ] Voice connection se odpojilo. Okamžitě aktivuji backup a čekám na obnovení...');
            ensureBackupActive('PRIMARY Disconnected').catch(() => {});

            try {
                await Promise.race([
                    entersState(conn, VoiceConnectionStatus.Signalling, 5_000),
                    entersState(conn, VoiceConnectionStatus.Connecting, 5_000),
                ]);
                console.log('[PRIMARY] Voice connection se automaticky znovu připojuje.');
            } catch {
                if (conn !== botState.connection || manuallyDisconnected) return;

                if (conn.state.status !== VoiceConnectionStatus.Destroyed && conn.rejoinAttempts < 5) {
                    console.log(`[PRIMARY] Pokouším se o rejoin (pokus #${conn.rejoinAttempts + 1}/5)...`);
                    const rejoined = conn.rejoin({
                        channelId: currentVoiceChannelId,
                        selfMute,
                        selfDeaf
                    });
                    if (rejoined) return;
                }

                console.log('[PRIMARY] [VAROVÁNÍ] Rejoin selhal nebo byl překročen limit pokusů. Spouštím bezvýpadkový handover...');
                performSeamlessPrimaryRefresh('PRIMARY Disconnected fallback').catch(() => {});
            }
        } else {
            // Backup bot se odpojil – obnovit jen pokud je stále potřeba
            const backupNeeded = handoverInProgress || !isBotReadyInTargetChannel(primaryState);
            if (!backupNeeded) return;

            console.log('[BACKUP] [VAROVÁNÍ] Backup se odpojil v době, kdy je potřeba. Obnovuji připojení...');
            try {
                await Promise.race([
                    entersState(conn, VoiceConnectionStatus.Signalling, 5_000),
                    entersState(conn, VoiceConnectionStatus.Connecting, 5_000),
                ]);
            } catch {
                if (conn !== botState.connection || manuallyDisconnected) return;
                if (handoverInProgress || !isBotReadyInTargetChannel(primaryState)) {
                    connectBotToVoice(backupState, { forceRecreate: true }).catch(() => {});
                }
            }
        }
    });

    conn.on(VoiceConnectionStatus.Destroyed, () => {
        clearBotJoinTimeout(botState);
        if (conn === botState.connection) {
            botState.connection = null;
        }
        if (manuallyDisconnected) return;

        if (botState === primaryState) {
            if (!handoverInProgress) {
                console.log('[PRIMARY] [VAROVÁNÍ] Voice connection bylo ukončeno (Destroyed). Aktivuji backup a plánuji reconnect...');
                ensureBackupActive('PRIMARY Destroyed').catch(() => {});
                schedulePrimaryReconnect(3000, true);
            }
        } else if (handoverInProgress || !isBotReadyInTargetChannel(primaryState)) {
            console.log('[BACKUP] [VAROVÁNÍ] Backup connection bylo ukončeno, ale stále je potřeba. Znovu se připojuji...');
            connectBotToVoice(backupState, { forceRecreate: true }).catch(() => {});
        }
    });

    conn.on('error', (error) => {
        console.error(`[${botState.name}] [CHYBA] Hlasové připojení narazilo na chybu:`, error);
    });
}

// Připojení konkrétního bota (PRIMARY nebo BACKUP) do cílového voice kanálu
async function connectBotToVoice(botState, { forceRecreate = false, waitForReadyMs = 0 } = {}) {
    if (!botState.client || !botState.client.isReady()) return false;
    if (manuallyDisconnected) return false;
    if (botState.isConnecting && !forceRecreate) return false;

    if (botState === primaryState) {
        clearPrimaryReconnectTimeout();
    }

    const channelId = currentVoiceChannelId;
    const guildId = currentGuildId;

    if (!isConfiguredId(channelId, 'DOPLŇ_ID_VOICE_KANALU') || !isConfiguredId(guildId, 'DOPLŇ_ID_SERVERU')) {
        console.log(`[${botState.name}] Hlasový kanál nebo server není nastaven. Připojení přeskočeno.`);
        return false;
    }

    botState.isConnecting = true;
    try {
        let guild = botState.client.guilds.cache.get(guildId);
        if (!guild) {
            try {
                guild = await botState.client.guilds.fetch(guildId);
            } catch {
                console.error(`[${botState.name}] [CHYBA] Server s ID ${guildId} nebyl nalezen. Ujistěte se, že bot je na tomto serveru.`);
                return false;
            }
        }

        let channel = guild.channels.cache.get(channelId);
        if (!channel) {
            try {
                channel = await guild.channels.fetch(channelId);
            } catch {
                console.error(`[${botState.name}] [CHYBA] Voice kanál s ID ${channelId} nebyl nalezen na serveru.`);
                return false;
            }
        }

        if (!channel || !channel.isVoiceBased()) {
            console.error(`[${botState.name}] [CHYBA] Kanál s ID ${channelId} není hlasový kanál.`);
            return false;
        }

        if (!hasVoicePermissions(channel, guild)) {
            console.error(`[${botState.name}] [CHYBA] Bot nemá oprávnění ViewChannel nebo Connect pro kanál ${channel.name} (${channel.id}).`);
            return false;
        }

        const botVoiceState = guild.members.me?.voice;
        if (
            !forceRecreate &&
            botState.connection &&
            botState.connection.state.status === VoiceConnectionStatus.Ready &&
            botState.connection.joinConfig.channelId === channel.id &&
            botVoiceState?.channelId === channel.id
        ) {
            console.log(`[${botState.name}] Už je ve správném voice kanálu a je připraven.`);
            return true;
        }

        if (manuallyDisconnected) return false;

        if (
            forceRecreate ||
            !botState.connection ||
            botState.connection.state.status === VoiceConnectionStatus.Destroyed ||
            botState.connection.joinConfig.channelId !== channel.id ||
            botState.connection.joinConfig.guildId !== guild.id
        ) {
            destroyBotConnection(botState);
        }

        console.log(`[${botState.name}] Připojuji se do voice kanálu: ${channel.name} (${channel.id})...`);

        const joinConfig = getVoiceJoinConfig(guild, botState.group);
        const conn = joinVoiceChannel(joinConfig);
        botState.connection = conn;
        attachBotListeners(botState, joinConfig.selfMute, joinConfig.selfDeaf);

        // Ochrana proti zaseknutí v Connecting/Signalling
        clearBotJoinTimeout(botState);
        botState.joinTimeout = setTimeout(() => {
            if (!manuallyDisconnected && botState.connection === conn && conn.state.status !== VoiceConnectionStatus.Ready) {
                console.log(`[${botState.name}] [VAROVÁNÍ] Připojení do voice kanálu trvá příliš dlouho...`);
                if (botState === primaryState) {
                    if (!handoverInProgress) {
                        performSeamlessPrimaryRefresh('PRIMARY join timeout').catch(() => {});
                    }
                } else if (handoverInProgress || !isBotReadyInTargetChannel(primaryState)) {
                    destroyBotConnection(backupState);
                    connectBotToVoice(backupState, { forceRecreate: true }).catch(() => {});
                }
            }
        }, 15_000);

        if (waitForReadyMs > 0) {
            try {
                await entersState(conn, VoiceConnectionStatus.Ready, waitForReadyMs);
                return true;
            } catch {
                console.error(`[${botState.name}] [VAROVÁNÍ] Nepodařilo se dosáhnout stavu Ready do ${waitForReadyMs}ms.`);
                return false;
            }
        }

        return true;
    } catch (error) {
        console.error(`[${botState.name}] [CHYBA] Nepodařilo se inicializovat připojení do voice kanálu:`, error);
        if (botState === primaryState) {
            schedulePrimaryReconnect(10_000, true);
        }
        return false;
    } finally {
        botState.isConnecting = false;
    }
}

// Registrace slash příkazů (/join, /leave) na hlavním botovi
async function registerSlashCommands() {
    try {
        if (isConfiguredId(currentGuildId, 'DOPLŇ_ID_SERVERU')) {
            const guild = primaryClient.guilds.cache.get(currentGuildId) || await primaryClient.guilds.fetch(currentGuildId);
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
        await primaryClient.application.commands.set(slashCommands);
        console.log('[INFO] Slash příkazy (/join, /leave) zaregistrovány globálně.');
    } catch (err) {
        console.error('[CHYBA] Nepodařilo se zaregistrovat slash příkazy:', err);
    }
}

// Zpracování slash příkazů (zamčeno na OWNER_ID)
primaryClient.on('interactionCreate', async (interaction) => {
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
        clearBackupReleaseTimeout();
        clearPrimaryReconnectTimeout();
        destroyBotConnection(backupState);

        currentGuildId = interaction.guildId;
        currentVoiceChannelId = targetChannel.id;
        heartbeatFailCount = 0;
        restartPingSent = false;

        await connectBotToVoice(primaryState, { forceRecreate: true });

        await interaction.editReply({
            content: `Připojuji se do kanálu **${targetChannel.name}** a nastavuji ho jako výchozí (backup je v pohotovosti).`
        });
        return;
    }

    if (interaction.commandName === 'leave') {
        manuallyDisconnected = true;
        clearPrimaryReconnectTimeout();
        clearBackupReleaseTimeout();
        heartbeatFailCount = 0;
        destroyBotConnection(primaryState);
        destroyBotConnection(backupState);

        await interaction.reply({
            content: 'Oba boti (hlavní i backup) se odpojili z hlasového kanálu. Automatické připojování je pozastaveno do dalšího použití `/join`.',
            flags: MessageFlags.Ephemeral
        });
    }
});

// Událost spuštění hlavního bota
primaryClient.once('clientReady', async () => {
    console.log(`[PRIMARY] Bot ${primaryClient.user.tag} je online a připraven!`);

    await registerSlashCommands();
    connectBotToVoice(primaryState);

    // 25denní připomínka restartu – hodinová kontrola kvůli limitu setInterval (~24.8 dne)
    const BOT_START_TIME = Date.now();
    const TWENTY_FIVE_DAYS_MS = 25 * 24 * 60 * 60 * 1000;
    let reminderSent = false;

    setInterval(() => {
        if (!reminderSent && (Date.now() - BOT_START_TIME) >= TWENTY_FIVE_DAYS_MS) {
            reminderSent = true;
            console.log('[INFO] Odesílám 25denní připomínku restartu do Staff kanálu...');
            sendRestartPing('Uplynulo 25 dní od posledního spuštění. Restartujte bota PŘED 30denním limitem Discord session, aby streak zůstal v pořádku! 🔁');
        }
    }, 60 * 60 * 1000);
});

// Sledování hlasového stavu hlavního bota
primaryClient.on('voiceStateUpdate', (oldState, newState) => {
    if (manuallyDisconnected || handoverInProgress) return;
    if (newState.id !== primaryClient.user?.id) return;

    const targetChannelId = currentVoiceChannelId;
    if (targetChannelId && newState.channelId !== targetChannelId) {
        console.log(`[PRIMARY] [VAROVÁNÍ] Byl přesunut nebo odpojen (nyní: ${newState.channelId || 'žádný'}). Aktivuji backup a obnovuji hlavního bota.`);
        ensureBackupActive('PRIMARY voiceStateUpdate').catch(() => {});
        schedulePrimaryReconnect(1500);
    }
});

primaryClient.on('shardResume', () => {
    if (!manuallyDisconnected) {
        console.log('[PRIMARY] Shard byl obnoven, kontroluji voice spojení...');
        schedulePrimaryReconnect(3000);
    }
});

primaryClient.on('shardReady', () => {
    if (!manuallyDisconnected) {
        console.log('[PRIMARY] Shard je připraven, kontroluji voice spojení...');
        schedulePrimaryReconnect(3000);
    }
});

// Události backup bota (je pouze v pohotovosti, připojí se když hlavní bot vypadne nebo probíhá handover)
if (backupClient) {
    backupClient.once('clientReady', () => {
        console.log(`[BACKUP] Bot ${backupClient.user.tag} je online a v pohotovosti (překryv handoveru: ${HANDOVER_OVERLAP_MS / 1000}s).`);

        // Pokud při startu backupu už hlavní bot není připraven v kanálu, hned nastoupí
        if (!manuallyDisconnected && !isBotReadyInTargetChannel(primaryState)) {
            ensureBackupActive('BACKUP ready while PRIMARY missing').catch(() => {});
        }
    });

    backupClient.on('voiceStateUpdate', (oldState, newState) => {
        if (manuallyDisconnected) return;
        if (newState.id !== backupClient.user?.id) return;

        const backupNeeded = handoverInProgress || !isBotReadyInTargetChannel(primaryState);
        if (backupNeeded && currentVoiceChannelId && newState.channelId !== currentVoiceChannelId) {
            console.log(`[BACKUP] [VAROVÁNÍ] Backup byl přesunut nebo odpojen, když je potřeba (nyní: ${newState.channelId || 'žádný'}). Okamžitě ho vracím!`);
            connectBotToVoice(backupState, { forceRecreate: true }).catch(() => {});
        }
    });

    backupClient.on('error', (err) => {
        console.error('[BACKUP] [CHYBA] Klient narazil na chybu:', err);
    });
}

// Hlídací pes (Heartbeat) - každou minutu zkontroluje stav hlavního i backup bota
setInterval(() => {
    if (!primaryClient.isReady()) return;

    if (manuallyDisconnected) {
        heartbeatFailCount = 0;
        return;
    }

    if (!isConfiguredId(currentGuildId, 'DOPLŇ_ID_SERVERU') || !isConfiguredId(currentVoiceChannelId, 'DOPLŇ_ID_VOICE_KANALU')) return;

    if (!isBotReadyInTargetChannel(primaryState)) {
        ensureBackupActive('heartbeat').catch(() => {});

        heartbeatFailCount++;
        console.log(
            `[HEARTBEAT] [VAROVÁNÍ] PRIMARY není v pořádku (selhání #${heartbeatFailCount}, backup Ready: ${isBotReadyInTargetChannel(backupState)}).`
        );

        if (heartbeatFailCount >= 3) {
            performSeamlessPrimaryRefresh('heartbeat').catch(() => {});
        } else {
            connectBotToVoice(primaryState, { forceRecreate: false }).catch(() => {});
        }

        if (heartbeatFailCount >= 5) {
            const backupStatus = isBotReadyInTargetChannel(backupState)
                ? 'Backup bot aktuálně drží kanál.'
                : 'Backup bot se zatím nepřipojil.';
            sendRestartPing(`Hlavní bot se nemůže připojit do voice kanálu již ${heartbeatFailCount} minut. ${backupStatus}`);
        }
    } else {
        heartbeatFailCount = 0;
        if (backupState.connection && !backupReleaseTimeout && !handoverInProgress) {
            scheduleBackupRelease('heartbeat cleanup');
        }
    }
}, 60_000);

// Korektní ukončení procesu (pro hosting / PM2 / Docker)
function gracefulShutdown(signal) {
    console.log(`[INFO] Přijat signál ${signal}, korektně ukončuji oba boty...`);
    manuallyDisconnected = true;
    clearPrimaryReconnectTimeout();
    clearBackupReleaseTimeout();
    destroyBotConnection(primaryState);
    destroyBotConnection(backupState);
    primaryClient.destroy();
    if (backupClient) {
        backupClient.destroy();
    }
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

// Kontrola konfigurace a přihlášení obou botů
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

primaryClient.login(process.env.DISCORD_TOKEN).catch(err => {
    console.error('[PRIMARY] [CHYBA] Nepodařilo se přihlásit hlavního bota k Discord API. Zkontrolujte DISCORD_TOKEN v .env.', err);
});

if (backupClient) {
    backupClient.login(BACKUP_DISCORD_TOKEN).catch(err => {
        console.error('[BACKUP] [CHYBA] Nepodařilo se přihlásit backup bota k Discord API. Zkontrolujte BACKUP_DISCORD_TOKEN v .env.', err);
    });
} else {
    console.log('[KONFIGURACE] BACKUP_DISCORD_TOKEN není nastavený. Bot běží bez záložního bota.');
}
