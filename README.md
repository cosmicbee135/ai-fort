# BoxBattles

BoxBattles is a browser-based game. The Three.js and Rapier npm packages are installed during the build and bundled into the site; players do not need to install npm, packages, or other software.

## Run locally

```sh
npm ci
npm run dev
```

Create a production build with `npm run build`. GitHub Actions also builds and deploys `dist/` to [the GitHub Pages site](https://cosmicbee135.github.io/boxbattles/) whenever changes are pushed to `main`.

If Pages is still configured to publish from a branch, a repository administrator must change **Settings → Pages → Build and deployment → Source** to **GitHub Actions** once. Then rerun the **Deploy to GitHub Pages** workflow.

Players need a modern browser with WebGL and Pointer Lock support. Managed Chromebooks may also require the administrator to allow the site and these browser features.
