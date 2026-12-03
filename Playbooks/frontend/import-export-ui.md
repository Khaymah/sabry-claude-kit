# Import and export UI

- **Situation:** the browser side of "upload products from Excel" and "export orders": the template download, the upload step, a preview with row errors in Arabic, the confirm button, a progress bar, "I closed the tab, did it finish?", the error report download, "undo this import", an export that takes minutes, "the exported file doesn't match my filters".
- **Skip when:** fewer than ~20 records (a form is simpler). Parsing, validation, apply, idempotency and revert on the server: `backend/files/import-export.md` and `backend/files/idempotent-imports.md`; export jobs and links: `backend/reporting/large-exports.md`; the upload mechanics (progress, cancel, resume): `frontend/file-upload-ui.md`.
- **Decision:** the browser never parses, validates or builds the data file: it uploads the file, then shows the server's import record through its statuses (validating → preview → applying → done) by polling one status endpoint, and applies only after an explicit confirm that states the partial-commit policy and the counts. Exports send the screen's parsed filters to start a job and download through the expiring link the job returns. Status names, endpoints and poll intervals follow the server playbooks when the project has none; the project's wizard and table components win. Server-side validation, tenant checks on every import and download, and no data built in the browser stay absolute.

## Levels

| Level | Pick when |
|---|---|
| Minimum | Upload, wait on one screen, show the summary and the error report link |
| Standard | Preview step with row errors, explicit confirm, progress that survives closing the tab, imports history, export jobs with a ready notification |
| Advanced | Column mapping for files from other systems, revert from the history, scheduled exports |

## Rules

### Minimum — always, never cut

- Offer a template file per import type from the server (headers in the expected order, Arabic header labels, one sample row). Users who start from the template make far fewer errors.
- Check type and size in the browser only as a convenience (`.xlsx`, `.csv`, at most the server's limit); the server re-checks and decides.
- Never read the spreadsheet in the browser to "pre-validate" or to send rows as JSON; the uploaded file is the input, so the server's schemas are the only rules.
- The confirm button starts the apply once: disabled while pending, and a repeat gets the existing progress, not a second apply.
- Row errors are shown by sheet row number (as Excel shows it, header = row 1), column label and an Arabic message from the error catalog (`frontend/validation-messages-arabic.md`), never a raw server string.
- Export links come from the server and are opened as downloads; never put filters, tokens or personal data in a link the user may share.

### Standard — adds

- Statuses drive the screen (server names win): `Validating` (progress), `Previewed` (summary + confirm), `NeedsFix` (errors, no confirm under `AllOrNothing`), `Applying` (progress), `Applied` (summary), `Failed` (reason and request id), `Reverted`, `Superseded` ("تم استبداله باستيراد أحدث" with a link). Poll only while the status is `Validating` or `Applying`.
- Poll `GET /imports/:Id` every 1 s for the first 10 s, then every 5 s, only while the tab is visible and the status is not final; a realtime event, when available, replaces polling (`frontend/realtime-ui.md`).
- The import id lives in the URL (`/imports/:Id`), so closing the tab, reloading or opening the link from a notification shows the same state.
- Preview: counts of new, updated, unchanged and failed rows, the policy in words ("لن يُطبَّق أي صف طالما يوجد خطأ" or "سيتم تطبيق الصفوف السليمة فقط"), the first 50 errors in a table, and "تحميل تقرير الأخطاء" for the full list.
- Upload response `200` with an existing import id (same file hash) navigates to that import with the message "تم رفع هذا الملف من قبل"; never a second preview.
- `409 IMPORT_IN_PROGRESS` shows a link to the running import; `409 IMPORT_ALREADY_STARTED` simply shows its progress.
- An imports history table per type (user, file name, status, counts, time) with the error report and summary per row (`frontend/tables-large-data.md`).
- Export: the button posts the parsed filters of the current screen (`frontend/tables-large-data.md` `ExportButton`); small exports download directly, large ones show "جارٍ تجهيز الملف" with a link to the exports list and a notification when `Ready`; an expired link shows "انتهت صلاحية الرابط" with "تصدير مرة أخرى".
- Progress bars use `role="progressbar"` with `aria-valuenow` and a text percentage; finishing is announced in a polite live region.

### Advanced — adds

- Column mapping: the server returns detected headers and suggestions; the user maps them with selects; the mapping is sent with the confirm and saved per type for next time.
- Revert from the history row with a confirm that names the counts; disabled after the server's revert window.
- Scheduled exports configured with a date-range token (`last7`, `thisMonth`), not fixed dates.

## Edge cases

| Case | Expected behaviour |
|---|---|
| User uploads the same file twice in a minute | Server returns the existing import; the UI opens it with "تم رفع هذا الملف من قبل" |
| Confirm clicked twice, or confirmed in two tabs (Twice / parallel) | One apply; the second answer is `409 IMPORT_ALREADY_STARTED`, shown as the current progress |
| Tab closed during `Applying`, reopened from history an hour later | Same URL shows `Applied` with its summary; no restart |
| `AllOrNothing` with 3 bad rows out of 10,000 | Status `NeedsFix`, confirm hidden, the 3 rows listed with sheet row numbers; the user fixes the file and uploads again |
| Data at 100×: 200,000-row file, 15,000 errors | Preview shows counts and the first 50 errors; the full list is the server's error report file; the page never holds 15,000 rows |
| A 50 MB file on a slow connection | Upload shows progress and cancel (`frontend/file-upload-ui.md`); a file above the server's limit is refused in the browser before upload and by the server with `413` |
| Attacker opens `/imports/<another tenant's id>` or another user's export link | `404`; the page shows "غير متاح", no counts or file names |
| CSV saved from Excel in Windows-1256 with Arabic headers | The server decodes it as cp1256 or rejects it (`backend/files/import-export.md`); on rejection the UI tells the user to save as "CSV UTF-8" or upload `.xlsx`, never shows garbled headers as errors |
| File with more rows than the type allows | Server answers `400 IMPORT_TOO_LARGE`; the UI states the row limit and suggests splitting the file |
| Export clicked twice with the same filters | Server returns the running export; the UI shows one pending item |
| Export ready but the user lost the permission meanwhile | Download returns `404`; the item shows "غير متاح" |
| Status endpoint returns `503 OVERLOADED` | Polling waits `Retry-After`, keeps the last known state on screen with a stale notice |

## Example — Standard, Next.js + TanStack Query

```tsx
const Working = new Set(["Validating", "Applying"])

export function useImport(Id: string) {
  const Scope = useScope()
  return useQuery({
    queryKey: [...ImportKeys.All(Scope), "Detail", Id] as const,
    queryFn: ({ signal }) => GetImport(Id, signal),
    refetchInterval: (Query) => {
      const Status = Query.state.data?.Status
      if (Status && !Working.has(Status)) return false
      return Query.state.dataUpdateCount < 10 ? 1_000 : 5_000
    },
  })
}

export function useConfirmImport(Id: string) {
  const Scope = useScope()
  const Client = useQueryClient()
  return useMutation({
    mutationFn: () => PostConfirmImport(Id),
    onSettled: () => Client.invalidateQueries({ queryKey: [...ImportKeys.All(Scope), "Detail", Id] }),
  })
}

export function ImportProgress({ Done, Total }: { Done: number; Total: number }) {
  const Percent = Total > 0 ? Math.min(100, Math.floor((Done / Total) * 100)) : 0
  return (
    <div role="progressbar" aria-valuemin={0} aria-valuemax={100} aria-valuenow={Percent} aria-label={Labels.ImportProgress} className="h-2 w-full rounded bg-gray-200">
      <div className="h-2 rounded bg-blue-700" style={{ inlineSize: `${Percent}%` }} />
    </div>
  )
}
```

Polling runs only while the status is `Validating` or `Applying`, so waiting states (`Previewed`, `NeedsFix`), final ones and any status the client does not know (`Superseded`, a newer server's name) stop it; confirming invalidates the key, the status becomes `Applying` and polling resumes. `refetchIntervalInBackground` stays `false`, so hidden tabs do not poll. `inlineSize` grows from the right in RTL. A `409 IMPORT_ALREADY_STARTED` from the confirm is not an error toast: the invalidation shows the progress. Other stacks: SWR `refreshInterval` as a function of the latest data gives the same polling; Vue Query has the same API.

## Verify

- [ ] `[M]` The browser never sends parsed rows; the network shows the file upload and status calls only.
- [ ] `[M]` Another tenant's import id returns `404` and the page shows "غير متاح".
- [ ] `[S]` Close the tab during apply and reopen the URL: the progress or the final summary shows.
- [ ] `[S]` Double-click Confirm: one apply on the server.
- [ ] `[S]` An `AllOrNothing` file with errors shows no confirm button and the sheet row numbers match Excel.
- [ ] `[A]` A mapping saved for one file is suggested for the next file of that type.

## Pitfalls

- **Parsing Excel in the browser and posting JSON rows** → rules drift from the server and big files freeze the tab → upload the file.
- **Progress kept only in component state** → lost on reload → import id in the URL, status from the server.
- **Polling forever** → load on the API and battery drain → stop at waiting and final statuses.
- **"Success" toast after upload** → users think the data is in → the toast comes after `Applied` with counts.

## Related

`backend/files/import-export.md` · `backend/files/idempotent-imports.md` · `backend/reporting/large-exports.md` · `frontend/file-upload-ui.md` · `frontend/tables-large-data.md` · `frontend/validation-messages-arabic.md` · `security/csv-formula-injection.md`
