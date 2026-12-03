# Translating articles and pages

- **Situation:** publishing the same article or page in Arabic and English (or more languages): request a translation, machine draft then a human translator and reviewer, publish each language on its own date, "the English version is out of date since the Arabic was corrected", hreflang between versions, the language switcher landing on a 404, a translator who should only edit English.
- **Skip when:** short bilingual fields on catalogue records (names, descriptions): paired columns in `backend/data/i18n-content.md`; the AI translation call itself (protected terms, glossary, checks): `ai/translation-ar-en.md`; UI strings: `frontend/rtl-i18n.md`.
- **Decision:** each language version is its own `Posts` row (`domains/content/cms-publishing.md`) (own slug, revisions, status, publish date, comments) joined by a `TranslationGroupId`, unique per `(TenantId, TranslationGroupId, Language)`; each translation records the source `SourceRevisionId` it was made from, and publishing a source revision marked significant sets every other version to `Outdated` without unpublishing it; a translation moves `Requested → Drafting → InReview → Approved` and is published only by a person, never straight from a machine draft; hreflang alternates and the language switcher are computed at render from the published members of the group only. Languages, statuses and codes are defaults when the project has none; the owner's workflow wins. Tenant filter, human approval before publishing a translation and validation at the edge stay absolute.

## Levels

| Level | Pick when |
|---|---|
| Minimum | Two languages, an editor writes both: groups, reciprocal hreflang, switcher |
| Standard | Translators and reviewers, machine drafts, outdated tracking, per-language publishing |
| Advanced | Three or more languages, translation vendors, translation memory and cost tracking |

## Rules

### Minimum — always, never cut

- `Posts.TranslationGroupId uuid NOT NULL` (the first version's id by default) and `Language` from a fixed list (`ar`, `en`; tenant setting for more); unique `(TenantId, TranslationGroupId, Language)` and slugs unique per `(TenantId, Language, Slug)` (`domains/content/cms-publishing.md`).
- Every version is published through the same publish path and public condition as any article (`PublicPost`, `domains/content/blog-news-publishing.md`); an unpublished translation is invisible like any draft.
- hreflang alternates list only published members of the group, reciprocally, plus `x-default` pointing at the tenant's primary language version when it is published (`frontend/seo-technical.md`); they are computed per render, so unpublishing one version removes it from every other page's alternates at once.
- The language switcher goes to the published version in that language; with none, it goes to that language's home or section page, never a `404`.
- Rendering sets `lang` and `dir` from the article's `Language`, not from the visitor's UI locale.
- Linking an article into another group or language is checked inside the tenant; another tenant's article id → `404 POST_NOT_FOUND`.

### Standard — adds

- `TranslationStatus`: `Requested → Drafting → InReview → Approved → Published`, plus `Outdated`; transitions through one guarded function (`backend/workflows/state-machines.md`); publishing a translation requires `Approved` → else `409 INVALID_TRANSITION`.
- Requesting a translation creates the target row with `SourceRevisionId` = the source's published revision, or, for an unpublished source, a `PostRevisions` snapshot of its draft inserted without publishing, and enqueues a machine draft job (`ai/translation-ar-en.md`); the draft is stored as the translation's draft revision with the model and prompt version, never published.
- Translators have `Translate` on assigned target languages only; editing another language's version or the source → `403 FORBIDDEN` (`backend/auth/rbac.md`).
- Source publish with `Significant = true` (set by the editor; corrections always significant): other versions whose `SourceRevisionId` differs become `Outdated`, a task goes to their translator, and they stay published; the page may show "the Arabic original was updated on …" when the owner wants it.
- Translating an outdated version shows a diff between its `SourceRevisionId` and the source's current revision, so only changed paragraphs are retranslated.
- Legal takedown of one version applies to the whole group by default (`blog-news-publishing.md`); unpublishing for editorial reasons applies to one version only.
- Deleting or unpublishing the primary-language version moves `x-default` to another published version; the group survives.
- Media alt text and captions come from the asset's per-language fields (`domains/content/media-library.md`); a translation without alt text in its language is blocked from publishing like any article.

### Advanced — adds

- Translation memory: approved segment pairs stored per tenant and reused for the machine draft; vendor exports and imports in XLIFF with ids per segment.
- Cost and turnaround per language and translator from the status timestamps.

## Edge cases

| Case | Expected behaviour |
|---|---|
| Two editors request the English translation at the same moment | Unique `(TenantId, TranslationGroupId, Language)`: one row; the second gets `409 TRANSLATION_EXISTS` |
| Arabic source corrected (significant) after the English went live | English stays published, marked `Outdated`; translator gets a task with the diff |
| Typo fix in the Arabic source marked not significant | No status change in other versions |
| English version unpublished | Arabic page's hreflang loses the English alternate on the next render; English switcher link goes to the English home |
| Machine draft finished, translator not started | Visible only in the admin; public URL `404`; never in the sitemap |
| Translator tries to publish straight from `Drafting` | `409 INVALID_TRANSITION` |
| English slug identical to the Arabic transliteration of another English article | Slug uniqueness is per language: `-2` suffix per the CMS rules |
| Attacker links their tenant's article into another tenant's group id | `404 POST_NOT_FOUND`; groups are matched inside the tenant |
| Primary Arabic version taken down for legal reasons | Whole group taken down (`410`) unless an editor records an exception |
| Data at 100×: 300k articles in 3 languages, hreflang per page | One indexed query on `(TenantId, TranslationGroupId)` returning at most 3 rows with slug and language; no per-language lookup |
| Twice / parallel: source publish marks versions outdated while a translator approves one | The translation row is updated with `WHERE "SourceRevisionId" <> $new` after the approval's lock: either the approval lands first and the version becomes `Outdated`, or the approval sees `Outdated` and fails with `409 INVALID_TRANSITION` |

## Example — Standard, Bun + Hono + Drizzle

```ts
const TranslationInput = z.object({ Language: z.enum(["ar", "en"]) })

export async function RequestTranslation(Ctx: TCtx, SourceId: string, Input: unknown) {
  const { Language } = TranslationInput.parse(Input)
  return Db.transaction(async (Tx) => {
    const [Source] = await Tx.select({ GroupId: Posts.TranslationGroupId, Language: Posts.Language, PublishedRevisionId: Posts.PublishedRevisionId })
      .from(Posts).where(and(eq(Posts.TenantId, Ctx.TenantId), eq(Posts.Id, SourceId)))
    if (!Source) throw new AppError("POST_NOT_FOUND", 404)
    if (Source.Language === Language) throw new AppError("VALIDATION_FAILED", 400, [{ Field: "Language", Code: "same_language" }])
    const SourceRevisionId = Source.PublishedRevisionId ?? (await SnapshotDraft(Tx, Ctx, SourceId))
    const [Row] = await Tx.insert(Posts).values({ TenantId: Ctx.TenantId, TranslationGroupId: Source.GroupId, Language, Status: "Draft", TranslationStatus: "Requested", SourceRevisionId, CreatedBy: Ctx.UserId })
      .onConflictDoNothing({ target: [Posts.TenantId, Posts.TranslationGroupId, Posts.Language] })
      .returning({ Id: Posts.Id })
    if (!Row) throw new AppError("TRANSLATION_EXISTS", 409)
    await EnqueueMany(Tx, Ctx.TenantId, [{ Name: "Translation.MachineDraft", Data: { PostId: Row.Id, SourceRevisionId }, DedupeKey: `Translation:${Row.Id}:${SourceRevisionId}` }])
    return { PostId: Row.Id }
  })
}

export async function MarkTranslationsOutdated(Tx: TTx, TenantId: string, GroupId: string, SourceId: string, RevisionId: string) {
  return Tx.update(Posts).set({ TranslationStatus: "Outdated" })
    .where(and(eq(Posts.TenantId, TenantId), eq(Posts.TranslationGroupId, GroupId), ne(Posts.Id, SourceId),
      ne(Posts.SourceRevisionId, RevisionId), inArray(Posts.TranslationStatus, ["InReview", "Approved", "Published"])))
    .returning({ Id: Posts.Id })
}

export const Alternates = (TenantId: string, GroupId: string) =>
  Db.select({ Language: Posts.Language, Slug: Posts.Slug, IsPrimary: Posts.IsPrimaryLanguage }).from(Posts)
    .where(and(PublicPost(TenantId), eq(Posts.TranslationGroupId, GroupId))).limit(10)
```

`SnapshotDraft` copies the source's draft into `PostRevisions` the way the publish path of `cms-publishing.md` does, without touching `PublishedRevisionId`. `MarkTranslationsOutdated` runs inside the source's publish transaction when the editor marked the revision significant; its `RETURNING` ids feed one task per translator through the outbox. Versions still `Requested` or `Drafting` are not marked: their draft job reads the newest source revision anyway. `Alternates` feeds both `hreflang` links and the switcher; the page adds `x-default` from the row with `IsPrimary`, or from the first published row when the primary is not public.

Other stacks: WPML or Polylang in WordPress model the same group; Contentful and Strapi locales keep one entry with per-locale fields, which works only when every language publishes together.

## Verify

- [ ] `[M]` Each published version's HTML lists exactly the published members as `hreflang`, reciprocally, plus `x-default`.
- [ ] `[M]` Unpublishing the English version removes it from the Arabic page's alternates and the switcher stops linking to it.
- [ ] `[S]` A significant source publish marks the published English version `Outdated` without unpublishing it.
- [ ] `[S]` A translator assigned to English gets `403` editing the Arabic source.
- [ ] `[S]` Parallel translation requests for one language create one row.
- [ ] `[A]` An XLIFF round trip keeps segment ids and reuses approved memory segments.

## Pitfalls

- **Both languages in one row with paired body columns** → one publish date, one slug, no separate review → one row per language in a group.
- **Publishing machine translation directly** → wrong names, numbers or tone go live → human approval first.
- **hreflang stored at publish time** → alternates to unpublished or deleted pages → compute at render.
- **Unpublishing the translation when the source changes** → readers lose the page for days → mark outdated, keep it live.

## Related

`backend/data/i18n-content.md` · `ai/translation-ar-en.md` · `domains/content/cms-publishing.md` · `domains/content/blog-news-publishing.md` · `frontend/seo-technical.md` · `frontend/locale-routing.md` · `backend/workflows/state-machines.md` · `domains/content/media-library.md`
