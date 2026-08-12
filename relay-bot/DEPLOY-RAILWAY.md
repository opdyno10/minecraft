# Production deployment: Railway + Neon

This relay is designed to run as one persistent Railway service. Neon remains the only database; do **not** add a Railway database.

## Deploy the relay

1. Create a private GitHub repository, and upload the contents of this `relay-bot` folder as the repository root. Do not upload `.env`.
2. In Railway, create a new project and choose **Deploy from GitHub repository**.
3. Select the repository. Railway detects `Dockerfile` and `railway.toml`.
4. Open the service **Variables** tab and add every variable below. Paste actual values only in Railway—never in GitHub:

```env
DATABASE_URL=postgresql://...neon.tech/neondb?sslmode=verify-full
DISCORD_TOKEN=
DISCORD_APPLICATION_ID=
DISCORD_GUILD_ID=
DEVELOPER_ROLE_ID=
RELAY_SIGNING_PRIVATE_KEY_PEM="-----BEGIN PRIVATE KEY-----\n...\n-----END PRIVATE KEY-----\n"
RELAY_SIGNING_PUBLIC_KEY_PEM="-----BEGIN PUBLIC KEY-----\n...\n-----END PUBLIC KEY-----\n"
```

5. Deploy. Confirm the Railway logs contain both `Relay listening on` and `Discord bot ready as`.
6. In **Settings → Networking**, select **Generate Domain**. Railway assigns a permanent HTTPS domain and automatically exposes the matching secure WebSocket endpoint. The relay derives its activation URL as `wss://<generated-domain>/client`.
7. Open `https://<generated-domain>/health`; it must return an `ok` JSON response.
8. In Discord run `/download`. The returned `discord-companion.json` now contains the real Railway `wss://` URL. Put it in the Minecraft `config` directory with the Fabric mod JAR.

## Operational requirements

- Create a Railway production environment (not a temporary trial) and configure spending/usage alerts.
- Keep the GitHub repository private. `.env` and all tokens must remain excluded.
- Rotate the already-shared Discord token and Neon password before deployment, then update the Railway variables.
- Use a single Railway instance for this release. Scaling past one instance requires shared pub/sub for WebSocket command routing.
- Configure a custom domain later if you want a stable branded relay address. Existing activation files embed the Railway domain at creation time.
