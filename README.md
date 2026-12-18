# AI-FORT

> Drop in. Build fast. Be the last one standing.

**AI-FORT** is a browser-based island builder and shooter. Grab your gear, move through the arena, and build your way into the fight.

## Play

**[Launch AI-FORT](https://ai-fort.cosmicbee135.workers.dev/)**

Click **Click to Play** to enter the game. The game runs in your browser—there is no app to install and no npm packages downloaded to players' devices.

## Classic-sway prototype

The `prototype/classic-sway` branch adds a temporary four-limb placeholder with an exaggerated, movement-reactive gait and pickaxe sway. The character asset and authored animations can replace this procedural prototype later.

| Key / input | Action |
| --- | --- |
| `W` `A` `S` `D` | Move |
| Mouse | Look around |
| Left-click | Swing, fire, use an item, or place a build |
| Right-click | Aim |
| `Space` | Jump |
| `Shift` | Crouch |
| `1` | Equip harvesting tool |
| `2`–`6` / mouse wheel | Choose an inventory slot |
| `Q` | Toggle build mode |
| `Z` `X` `C` `V` | Choose wall, floor, ramp, or roof |
| `R` | Reload or rotate a ramp |
| `G` | Edit the build you're looking at |
| `Esc` | Release the mouse |

Hold left-click to place builds quickly. In edit mode, drag across tiles and release to apply; right-click resets the edit.

## Chromebook & browser

AI-FORT is a static website. Three.js and Rapier are bundled into the site when it is built, so players do not need to install software, npm, or game packages. The game needs a modern browser with **WebGL** and **Pointer Lock** support. On a managed Chromebook, the administrator may need to allow the site or those browser features.

## Run and build

Requires Node.js for development/building only:

```sh
npm ci
npm run dev
```

Create the production site in `dist/`:

```sh
npm run build
```

Pushes to `main` build and deploy the site and multiplayer room Worker to Cloudflare with the workflow in `.github/workflows/deploy-cloudflare.yml`. The repository needs the `CLOUDFLARE_API_TOKEN` and `CLOUDFLARE_ACCOUNT_ID` Actions secrets. The Cloudflare deploy uses `wrangler.jsonc` and serves the built `dist/` files at the Worker URL.

The multiplayer prototype lets up to eight players create or join a room with a six-character code and see one another move. Movement is sent by each browser and relayed by a Cloudflare Durable Object; combat, health, and building are not synchronized or server-authoritative yet. The GitHub Pages workflow remains available and keeps the project path configured for that host.

To temporarily preview the `prototype/classic-sway` branch at the same Pages URL, manually run **Deploy to GitHub Pages** from the `main` branch and choose that branch under **Branch to build and publish**. This replaces the live version; choose `main` and run the workflow again to restore it.
