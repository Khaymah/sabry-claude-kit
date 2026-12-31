# Modules

Ready parts of the reference. Each is a folder that installs with one command, brings its pages, sheets, words in both languages and tests, and works without the others.

```bash
node "<skill>/scripts/create.mjs" <new-folder> --all          # the complete example
node "<skill>/scripts/create.mjs" <new-folder> requests org   # the kit and two modules
node "<skill>/scripts/add-module.mjs" <project> live          # into a project that has the kit
```

`add-module` copies to `src/modules/<id>`, merges the words, adds missing packages and rewrites `src/app/modules.ts`. It refuses to write over a folder or a word that exists.

| Module | Gives | Page | Needs a server for |
|---|---|---|---|
| `requests` | the main work list: source and channel chips, ten filters at once, groups, inline edit, bulk, record file with previous/next, every shape of side sheet | `/requests` | list, create, edit, delete, assign, quotes |
| `calendar` | month and week, reminders and meetings, bell in the top bar | `/calendar` | the events of one user |
| `insights` | counting tiles with change, column chart, who reached the target, funnel, reasons | `/insights` | one call per period |
| `org` | company chart with card drag, tree on phones, list, moving with undo | `/team` | people and who they report to |
| `access` | sign-in by code, phone, email or username; invitation; forgotten password; two steps with spare codes; devices; roles and permissions; allowed networks | `/access`, the gate, the Account tab | all of it, see below |
| `data-io` | quick and advanced export, templates, scheduled reports, import wizard with review, history | `/data` | schedules, history, imports over a few thousand rows |
| `documents` | Markdown read as a document with its source, a note when a word does not show, versions, comparison of two of them, writing | `/documents` | texts and their versions |
| `rules` | block editor, versions, who agreed, values that update by themselves | `/rules` | rules and agreements |
| `trash` | restore or delete for good, 30 days | `/trash` | soft delete |
| `live` | who is here, what they edit, edit lock, changes that arrive at once | top bar and every sheet | a socket |
| `help` | questions, what is new with an unseen mark | `/help`, `/news` | nothing, the text is in `content.ts` |

## How they plug in

- `src/app/module.ts` is the contract: `pages`, `sheets`, `TopBar`, `Account`, `Overlay`, `Gate`, `SheetFrame`, `datasets`, `targets`. `App.tsx`, `nav.ts` and `SheetHost` read the list and need no edit.
- Write a new part of the project the same way: copy the nearest module, keep its `index.ts` shape. Import pages with `retryLazy` (never plain `lazy`: the shell asks a page to load ahead) and sheets with `sheetView` (they load while the browser is idle, so the first sheet opens at once).
- **Never import `@/app/nav`, `@/app/modules`, `@/app/pages` or `@/app/pageLoads` from a file that `index.ts` loads directly.** They read the list while it is being built and the page stays blank. Inside a lazy page or sheet it is fine.
- `app/directory.ts` holds people and who is signed in. `app/access.ts` answers `can('requests.create')` and `sees('requests')`; without the `access` module everything is allowed.
- A record type that can be locked says so in its sheet: `edits: 'request'`, `views: 'request'`.
- A list joins import and export by giving a `datasets` or `targets` entry. Copy `modules/requests/dataset.ts`.

## From sample data to the real API

The data of a module is in one file: `store.ts`, `io.ts` or `mockApi.ts`. Pages call its functions and never touch the data.

1. Keep the function names. Turn each into a call, and each `useX` into a `useQuery`.
2. On success, invalidate the query. With `live`, send an event and invalidate there too.
3. A list over a few thousand rows sorts, filters and pages on the server: use `remote` as `pages/records` does. The filter keys in the address are the query.
4. Delete the sample rows and `lib/sample.ts`.
5. Replace the demo connection, which answers 200 whenever no `?connection=` flag is set: in `main.tsx` the `./app/mockServer` import, `probeServer` inside `watchConnection` and the `startDemoConnection();` line; then `app/mockServer.ts`, the `answer(…)` calls, and `probeServer()` in `modules/access/Gate.tsx`.

**`access`: sign-in is steps:** the email and password first, then the code screen only for an account that has two-step on, then any consent or link screen on its own; never one form holding all of them.

**Security is the server's job.** The browser side of `access` shows the right screens; it protects nothing.

- Check the role, the network and the session on every request, not only at sign-in. The trusted address comes from your proxy, not from a header the client can write.
- Hash passwords. Keep the two-step secret and the spare codes on the server, encrypted and hashed; accept a code once.
- Answer the same way, in the same time, for an unknown user and a wrong password. Limit tries per account and per address.
- Reset and invitation links work once and expire. Changing a password ends the other sessions.

**`live` with a real server:** in `modules/live/index.ts` replace `openBroadcast()` with `openSocket('wss://…')`. The server must set the sender's identity itself, send each person only what they may see, and refuse a save when the record's version is not the one the person opened. The lock is a courtesy between people; the version check is what prevents lost work.

## "For trying only" boxes

Sample sign-in buttons, the current two-step code and the sample colleague appear in `npm run dev`, or in a build made with `VITE_DEMO=1`. A normal build has none of them.

To open a sign-in screen directly while testing: `/?gate=login` (with `&reason=idle`, or another sign-out reason), `/?gate=forgot`, `/?gate=invite&user=u16`, `/?gate=enroll&user=u15`.
