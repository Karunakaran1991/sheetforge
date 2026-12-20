# SheetForge

Web app that exports Revit sheets from Autodesk Construction Cloud (ACC) as PDFs and renames them using a user-defined combination of title-block and sheet parameters. Runs locally in a browser; Node/Express backend, vanilla JS frontend, no build step.

## Features

- Sign in with Autodesk (3-legged OAuth) or paste an APS access token.
- Browse ACC hubs → projects → folders, pick a Revit `.rvt` version.
- Read sheet and title-block parameters via the ACC **Model Properties API**, using the APS **Model Derivative API** for the translation and the list of sheets.
- Build a filename pattern by picking parameters as chips, drag to reorder, set a separator.
- Live preview of every sheet's filename, with extra parameter columns of your choice and an Excel export.
- Save several named filename settings and load them for any model.
- Export only the sheets you need: pick a Revit view/sheet set, tick sheets, group them by a parameter, or save your own sheet sets.
- Trigger the ACC **Construction Files Export** to produce sheet PDFs.
- Deliver the renamed PDFs by either:
  - Uploading to a chosen ACC folder (5-step Data Management + OSS upload).
  - Downloading everything as a single ZIP.
  - Or both.

## Prerequisites

- Node.js 18+ and npm.
- An **APS (Autodesk Platform Services) app** registered at https://aps.autodesk.com/myapps with:
  - `Autodesk Construction Cloud` API access.
  - `Data Management`, `Model Derivative` API access.
  - Callback URL set to `http://localhost:8080/auth/callback` (or your deploy URL).
- An ACC project that your Autodesk account has access to, containing a `.rvt` file.

## Getting started (local)

```bash
git clone <this repo>
cd SheetForge/server
cp .env.example .env
# open .env and paste your APS_CLIENT_ID, APS_CLIENT_SECRET, SESSION_SECRET
npm install
npm run dev
```

Open http://localhost:8080, sign in with Autodesk, and you should see your ACC hubs.

## Environment variables

| Name | Required | Description |
|------|----------|-------------|
| `APS_CLIENT_ID` | yes | OAuth client ID from APS developer portal |
| `APS_CLIENT_SECRET` | yes | OAuth client secret |
| `APS_CALLBACK_URL` | yes | Matches the callback URL registered on the APS app |
| `SESSION_SECRET` | yes | Long random string used to sign the session cookie |
| `PORT` | no | Defaults to `8080` |
| `NODE_ENV` | no | Set to `production` behind a TLS-terminating proxy to enable secure cookies |

## How filename renaming works

1. When you pick a Revit version, the app sends the version URN to the Model Derivative API, requesting (or reusing) an SVF2 translation. The first run on a given version takes longer because the translation has to complete.
2. Once the derivative is ready, the server reads the sheets, title blocks and Project Information in one go through the ACC Model Properties API (or, if that fails, from the model's property database). Parameters of the sheet go under `Sheet.<name>`, including shared and project parameters. Title blocks are matched to sheets by sheet number and name; their own parameters go under `TitleBlock.<name>`. Project Information values (from the same source and the translation manifest) are added to every sheet under `ProjectInfo.<name>`.
3. The UI shows the union of all parameter keys in a table you can sort, search and filter. You tick and order the ones you want in the filename and set a separator (default `" - "`).
4. When you run the export, the server triggers the ACC Construction Files export in parallel with the naming pipeline, extracts the resulting PDFs in memory, matches each PDF to a sheet by its sheet number, and renames accordingly.
5. Filenames are sanitized (Windows-reserved characters stripped, reserved device names like `CON` escaped, trailing dots/spaces trimmed, collisions deduped with `-1`, `-2`).

## Repository layout

```
server/
  src/
    index.js                app assembly
    config.js               env loading + validation
    middleware/             auth guard + error handler
    routes/                 auth / data / metadata / export / upload
    services/               apsClient, derivativeService, exportService,
                            namingService, uploadService
public/
  index.html                single-page shell
  css/style.css
  js/                       api, tree, naming, app
```

All state is per-session. Picking a model always reads its newest version from Autodesk again; the server keeps only the last one read, in memory, to name its PDFs. Exported PDFs are held in memory during an export and dropped when it ends (or after an hour if the page was closed).

## Deployment notes

The app is a standard Node/Express process — any host that runs Node works.

- **Azure App Service:** set `NODE_ENV=production`, configure the env vars under *Configuration* or link to a Key Vault, point the startup command at `node server/src/index.js`. The trust-proxy is already set to `1`.
- **Fly.io / Render / Railway / Docker:** expose `PORT`, copy in the repo, run `npm install --prefix server`, then `npm start --prefix server`.
- **Callback URL** must match whatever host you deploy to (e.g. `https://yourapp.example.com/auth/callback`) and be registered on the APS app.

## Known limitations

- Exported PDFs are held in memory while an export runs, so large exports need RAM.
- Sheet ↔ PDF matching relies on the sheet number appearing in the PDF filename. If your Revit export template produces unusual names, adjust `matchFilesToSheets` in `server/src/services/namingService.js`.
- A title block is recognised by having a sheet number and at least one of Sheet Issue Date, Drawn By, Checked By, Designed By or Approved By. Sheets without one get a message and empty `TitleBlock.*` values. To recognise others, extend `TITLE_BLOCK_FIELDS` in `modelPropertiesService.js`.
- Only 3-legged OAuth / user-delegated access is supported. For server-to-server workflows (2-legged), add a separate route.

## License

MIT — see [LICENSE](LICENSE).
