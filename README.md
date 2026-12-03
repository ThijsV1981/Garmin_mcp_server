# Garmin MCP server (Cloudflare Workers)

Persoonlijke MCP-server voor de Garmin Connect Personal API, gehost als Cloudflare Worker en te koppelen als custom connector in claude.ai. Werkt op telefoon, web en in geplande taken, zonder dat je Mac aan hoeft te staan.

- Tools: dezelfde als [`garmin-personal-mcp`](https://github.com/Mason-Levyy/garmin-personal-mcp) 0.2.0 (activiteiten, slaap, HRV, rusthartslag, stress, body battery, gewicht, profiel, HS-zones), nu in TypeScript in `src/tools.ts`.
- Toegevoegd: OAuth met één wachtwoord, en `garmin_get_activity_streams`: hartslag, snelheid, cadans, vermogen en hoogte per interval uit het .FIT-bestand.
- Toegevoegd: `intervals_upsert_workouts` en `intervals_list_workouts`: geplande workouts (als .FIT) in je intervals.icu-kalender zetten en terugkijken. intervals.icu stuurt ze door naar Garmin Connect. Upsert op `external_id` (prefix `lr-`), dus opnieuw sturen overschrijft; met `prune_from`/`prune_to` verdwijnen `lr-`-workouts die niet meer in het plan staan. Workouts die je zelf in intervals.icu maakt, blijven altijd staan.
- Verwijderd: `garmin_download_activity` (sloeg het bestand alleen op de server op).
- "Vandaag" is de datum in `TIMEZONE` (standaard `Europe/Amsterdam`, in `wrangler.jsonc`).

## Installatie op Cloudflare (Mac)

### 1. Node en Cloudflare-account

```bash
brew install node
git clone https://github.com/ThijsV1981/Garmin_mcp_server.git
cd Garmin_mcp_server
npm install
npx wrangler login
```

### 2. KV-namespace voor OAuth

```bash
npx wrangler kv namespace create OAUTH_KV
```

Zet de `id` die dit print in `wrangler.jsonc` op de plek van `REPLACE_WITH_KV_NAMESPACE_ID`. Hierin staan de OAuth-koppelingen (tokens alleen als hash).

### 3. Secrets zetten

`wrangler secret put` vraagt zelf om de waarde met een verborgen prompt, dus niets komt in je shell-historie of in de repo:

```bash
npx wrangler secret put GARMIN_PERSONAL_API_KEY   # Garmin Connect → Instellingen → Personal API
npx wrangler secret put LOGIN_PASSWORD            # min. 12 tekens, typ je bij het koppelen in claude.ai
npx wrangler secret put INTERVALS_API_KEY         # optioneel: intervals.icu → Settings → Developer Settings
```

De eerste `secret put` maakt de Worker `garmin-mcp-thijs` aan als die nog niet bestaat.

### 4. Deployen en checken

```bash
npx wrangler deploy
curl https://garmin-mcp-thijs.<jouw-subdomein>.workers.dev/healthz    # verwacht {"ok":true}
```

`wrangler deploy` print de exacte URL.

### 5. Koppelen in claude.ai

Voeg een custom connector toe met URL `https://garmin-mcp-thijs.<jouw-subdomein>.workers.dev/mcp` (of vervang de URL van de bestaande Fly-connector). Je komt op dezelfde donkere inlogpagina: wachtwoord invullen, klaar. Daarna blijft de koppeling geldig zolang hij binnen 90 dagen ververst wordt.

### Onderhoud

| Wat | Hoe |
|---|---|
| Garmin-key verloopt (Garmin mailt een week vooraf) | Nieuwe key maken → `npx wrangler secret put GARMIN_PERSONAL_API_KEY` |
| Wachtwoord wijzigen | `npx wrangler secret put LOGIN_PASSWORD` |
| intervals.icu-key vervangen | `npx wrangler secret put INTERVALS_API_KEY` |
| Logs bekijken | `npx wrangler tail` |
| Testen | `npm test` en `npm run typecheck` |
| Lokaal draaien | Zet secrets in `.dev.vars` (staat in `.gitignore`), dan `npm run dev` |

### Kosten

Het gratis Workers-plan (100.000 requests per dag) is ruim genoeg qua aantal, maar geeft 10 ms CPU-tijd per request. Alle tools blijven daar ruim onder, behalve `garmin_get_activity_streams`: het uitpakken en lezen van een .FIT-bestand kost grofweg 10 ms per uur activiteit, dus lange activiteiten kunnen op het gratis plan worden afgebroken. Het Workers Paid-plan ($5 per maand) heeft 30 seconden.

### Beveiliging in het kort

- Alles behalve `/healthz` en de OAuth-endpoints vereist een geldige bearer-token.
- Alleen redirect-URL's naar `claude.ai` en `claude.com` worden geaccepteerd (`ALLOWED_REDIRECT_HOSTS` in `wrangler.jsonc`), bij registratie en bij het inloggen.
- OAuth via [`@cloudflare/workers-oauth-provider`](https://github.com/cloudflare/workers-oauth-provider): access-token 1 uur, refresh 90 dagen. Tokens staan alleen als hash in KV.
- Fout wachtwoord: 2 seconden vertraging per poging.
- De Garmin- en intervals.icu-keys staan alleen als Worker-secret, nooit in de repo.

---

## Oude Fly.io-installatie

De Python-versie (`app.py`, `oauth.py`, `streams.py`, `intervals.py`, `Dockerfile`, `fly.toml`) blijft staan tot de Worker werkt en de connector in claude.ai is omgezet. Daarna kunnen die bestanden en de Fly-app weg.

### Eenmalige installatie (Mac)

#### 1. Fly-CLI en account

```bash
brew install flyctl
fly auth signup   # of: fly auth login
```

#### 2. Garmin-key

Garmin Connect (web) → Instellingen → Personal API → *Create Key*. Kies een looptijd (max. 1 jaar) en kopieer de key; Garmin toont hem één keer.

#### 3. App aanmaken

```bash
git clone https://github.com/ThijsV1981/Garmin_mcp_server.git
cd Garmin_mcp_server
fly apps create garmin-mcp-thijs
```

Is de naam bezet, kies een andere en pas `app = ...` in `fly.toml` aan.

#### 4. Secrets zetten

Plak de waarden bij de verborgen prompt, zo komen ze niet in je shell-historie:

```bash
printf "Garmin-key: "; read -s GK; echo
printf "Inlogwachtwoord (min. 12 tekens): "; read -s PW; echo
fly secrets set GARMIN_PERSONAL_API_KEY="$GK" LOGIN_PASSWORD="$PW" OAUTH_SIGNING_KEY="$(openssl rand -hex 32)"
unset GK PW
```

Het inlogwachtwoord is wat je straks één keer intypt bij het koppelen in claude.ai. Bewaar het in je wachtwoordmanager.

#### 5. Deployen en checken

```bash
fly deploy --ha=false
curl https://garmin-mcp-thijs.fly.dev/healthz    # verwacht {"ok":true}
```

`fly deploy` maakt de machine zelf aan op basis van `fly.toml`; in het Fly-dashboard hoef je niets aan te maken. `--ha=false` zorgt dat het bij één machine blijft (standaard zet Fly er twee neer voor redundantie, die heb je hier niet nodig).

#### 6. Koppelen in claude.ai

Voeg een custom connector toe met URL `https://garmin-mcp-thijs.fly.dev/mcp`. Je komt op een donkere inlogpagina: wachtwoord invullen, klaar. Daarna blijft de koppeling 90 dagen geldig en ververst hij zichzelf.

#### 7. intervals.icu (optioneel)

intervals.icu → Settings → Developer Settings → API key kopiëren. Daarna:

```bash
printf "intervals.icu-key: "; read -s IK; echo
fly secrets set INTERVALS_API_KEY="$IK"
unset IK
```

Zet in intervals.icu bij Settings → Connections → Garmin het uploaden van geplande workouts aan, dan komen ze op je horloge.

### Onderhoud

| Wat | Hoe |
|---|---|
| Garmin-key verloopt (Garmin mailt een week vooraf) | Nieuwe key maken → `fly secrets set GARMIN_PERSONAL_API_KEY="..."` (via `read -s` zoals hierboven) |
| Alle koppelingen intrekken | `fly secrets set OAUTH_SIGNING_KEY="$(openssl rand -hex 32)"` en daarna opnieuw koppelen |
| Wachtwoord wijzigen | `fly secrets set LOGIN_PASSWORD="..."` |
| intervals.icu-key vervangen | `fly secrets set INTERVALS_API_KEY="..."` (via `read -s`) |
| Logs bekijken | `fly logs` |
| Update van upstream | Versie in `requirements.txt` ophogen → `fly deploy` |

### Beveiliging in het kort

- Alles behalve `/healthz` en de OAuth-endpoints vereist een geldige bearer-token.
- Alleen redirect-URL's naar `claude.ai` en `claude.com` worden geaccepteerd (`ALLOWED_REDIRECT_HOSTS`).
- Tokens zijn HMAC-ondertekend en stateless (access 1 uur, refresh 90 dagen), zodat ze een herstart van de machine overleven. Losse tokens intrekken kan niet: roteer daarvoor de signing key.
- Fout wachtwoord: 2 seconden vertraging per poging.
- De Garmin-key staat alleen als Fly-secret, nooit in de repo.

### Kosten

Eén shared-cpu-1x-machine met 256 MB in `ams`, die stopt als er geen verkeer is en bij een request weer opstart (eerste call een paar seconden trager). Bij dit gebruik verwaarloosbaar.
