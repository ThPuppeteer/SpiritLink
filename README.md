# SpiritLink - 24/7 Discord Voice AFK Bot

Tento Discord bot je speciálně navržen tak, aby byl neustále (24/7) připojen ve zvoleném hlasovém (voice) kanálu na vašem Discord serveru. Pomáhá tak sbírat hlasovou aktivitu a statistiky/streaky pro členy serveru.

## Klíčové vlastnosti
- **24/7 připojení**: Bot se okamžitě po spuštění připojí do zvoleného kanálu.
- **Automatické znovupřipojení**: Pokud dojde k výpadku připojení nebo bota někdo ručně odpojí/přesune, bot se během několika sekund vrátí zpět.
- **Úspora výkonu a sítě**: Bot má možnost automatického ztlumení (selfMute) a vypnutí poslechu (selfDeaf), což výrazně snižuje přenos dat na hostingu.
- **Konfigurace přes `.env`**: Snadná konfigurace a bezpečné uložení citlivých údajů.

---

## Rychlý návod k instalaci a spuštění

### 1. Stažení závislostí
Pokud instalujete bota poprvé na hostingu, spusťte v této složce příkaz:
```bash
npm install
```

### 2. Nastavení `.env` souboru
Vytvořte soubor `.env` (můžete zkopírovat `.env.example`) a vyplňte následující položky:

```env
DISCORD_TOKEN=tvuj_token_bota
GUILD_ID=id_tveho_serveru
VOICE_CHANNEL_ID=id_voice_kanalu
STAFF_CHANNEL_ID=id_staff_kanalu_volitelne
SELF_MUTE=true
SELF_DEAF=true
```

> **Jak získat ID kanálu a serveru?**
> V nastavení Discordu v sekci *Vzhled* (Appearance) / *Pokročilé* (Advanced) zapněte **Vývojářský mód** (Developer Mode). Poté stačí kliknout pravým tlačítkem na server/kanál a vybrat **Kopírovat ID**.

### 3. Povolení intentů v Discord Developer Portálu
Ujistěte se, že váš bot má v **Discord Developer Portálu** v sekci **Bot** povolené následující intenty (Privileged Gateway Intents):
- **Server Members Intent** (volitelné pro správu)
- A především má bot dostatečná práva na serveru (právo vidět kanál a připojit se do něj).

### 4. Spuštění bota
Bota můžete spustit jednoduše příkazem:
```bash
npm start
```

---

## Interaktivní Slash Příkazy

Bot nyní podporuje dva Slash příkazy, které můžete použít přímo v Discord chatu:

- **`/join [kanal]`**
  - Připojí bota do hlasového kanálu.
  - Pokud nezadáte parametr `[kanal]`, bot se připojí do hlasového kanálu, ve kterém se právě nacházíte vy.
  - Tento kanál se stane novým výchozím kanálem, a bot se do něj bude automaticky vracet v případě odpojení/výpadku.
- **`/leave`**
  - Odpojí bota z hlasového kanálu a dočasně vypne automatické znovupřipojování (heartbeat).
  - Bot zůstane odpojen, dokud jej znovu nepřipojíte pomocí `/join`.

> [!IMPORTANT]
> Pro použití slash příkazů se ujistěte, že při zvaní bota na váš server (nebo v nastavení bota) byl povolen scope `applications.commands`.

---

## Nasazení na vagonbrei.eu

1. Nahraj repozitář na GitHub (soubory `.env` a `node_modules/` jsou ignorovány přes `.gitignore`).
2. V panelu hostingu **vagonbrei.eu** vytvoř Node.js službu (Node `>=18.0.0`) a propoj ji s GitHub repozitářem (nebo nahraj soubory projektu bez `node_modules/` a `.env`).
3. V nastavení služby (Environment Variables) nebo v souboru `.env` přímo na hostingu nastav proměnné:
   - `DISCORD_TOKEN`
   - `GUILD_ID`
   - `VOICE_CHANNEL_ID`
   - `STAFF_CHANNEL_ID` (volitelné – pro pingy do staff kanálu při delším výpadku nebo po 25 dnech běhu)
   - `SELF_MUTE` (`true` / `false`)
   - `SELF_DEAF` (`true` / `false`)
4. Jako spouštěcí soubor nastav `index.js` (nebo příkaz `npm start`).

---

## Tipy pro 24/7 běh na hostingu

Aby bot běžel neustále, i když zavřete terminál, doporučujeme použít proces manager **PM2** nebo standardní nástroje vašeho hostingu (např. spouštěcí příkaz `npm start` na Renderu, Railway apod.).

### Spuštění přes PM2:

1. **Instalace PM2** (pokud není nainstalován):
   ```bash
   npm install pm2 -g
   ```

2. **Spuštění bota pod PM2**:
   ```bash
   pm2 start npm --name "spiritlink-afk" -- start
   ```

3. **Automatický start po restartu serveru**:
   ```bash
   pm2 startup
   pm2 save
   ```

4. **Sledování logů**:
   ```bash
   pm2 logs spiritlink-afk
   ```
