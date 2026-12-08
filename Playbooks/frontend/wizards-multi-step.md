# Multi-step wizards

- **Situation:** a form split into steps: onboarding, checkout (address, shipping, payment), loan or job application, product listing, company setup, "next and back", a progress bar, "it lost what I typed when I pressed Back", "the user skipped a step by editing the URL".
- **Skip when:** the form fits on one screen (`forms.md`), or the steps are separate records saved independently (then each is its own form).
- **Decision:** one react-hook-form instance holds all steps, each step validates with its own slice of the shared Zod schema before moving on, the current step lives in the URL (`?Step=address`), and the server draft (`backend/workflows/drafts-autosave.md`) is the durable copy; the final submit runs the full schema on the server and is idempotent. Navigation to a step whose earlier steps are invalid lands on the first incomplete step. The project's wizard component, step names and draft API win over the defaults below; server validation of the whole submission stays absolute.

## Levels

| Level | Pick when |
|---|---|
| Minimum | 2–4 steps, in-memory state, full validation on the server at submit |
| Standard | Steps in the URL, server draft with autosave, steps that depend on earlier answers |
| Advanced | Branching flows, resume on another device, steps edited by several people |

## Rules

### Minimum — always, never cut

- One form instance above the steps (`FormProvider`); steps are views over it. Unmounting a step never loses its values (`shouldUnregister: false`, the default).
- Next validates only the current step's fields (`trigger(StepFields)`); Back never validates and never loses input.
- The final submit sends the whole object; the server validates everything again with the full schema and answers `400 VALIDATION_FAILED` with `Details: [{ Field, Code }]` (`backend/api/error-format.md`); the wizard maps each field to its step through the step list and jumps to the first step with an error (`forms.md`).
- Submit is single-flight with an `Idempotency-Key` created when the wizard opens; a double click or a network retry reuses it and creates one record (`backend/reliability/idempotency.md`). After any 4xx answer the wizard takes a new key: the server replays a stored 4xx for the old key and rejects a corrected body under it with `422`.
- Prices, totals, eligibility and stock shown on a review step come from the server for the current answers, never computed only in the browser.

### Standard — adds

- Step id in the URL (`?Step=shipping`) with `router.push` between steps so browser Back goes to the previous step; the id is validated against the known list, and an unknown or not-yet-reachable step redirects (`replace`) to the first incomplete step.
- Autosave the draft 800 ms after the last change and on step change, with its `Version`; show "Saved" / "Saving…" / "Not saved, retry"; a `409 DRAFT_CONFLICT` opens the conflict dialog (`backend/workflows/drafts-autosave.md`).
- An answer that changes later steps (country, plan, customer type) clears or re-validates the dependent fields and marks those steps incomplete; the progress indicator reflects it.
- On step change, move focus to the step heading and announce "Step 2 of 4: Shipping" in a live region (`accessibility.md`); the progress indicator is a list with `aria-current="step"`, mirrored in RTL.
- Unsaved-changes guard while dirty and not yet autosaved (`forms.md`); removed after submit.
- After a successful submit, `replace` to the result page and clear the draft, so Back cannot return to a submitted wizard.

### Advanced — adds

- Branching steps come from a declared graph (`Steps: { Id, Fields, Next(Values) }`) shared with the server, which rejects a submission that followed an impossible path.
- Resume on another device loads the draft's data and `CurrentStep`; local unsent edits are offered for merge.
- Long wizards show per-step completion and allow jumping to any completed step from the review page.

## Edge cases

| Case | Expected behaviour |
|---|---|
| User edits the URL to `?Step=review` on first load | Redirect (`replace`) to the first incomplete step; review never renders with missing answers |
| Attacker skips the client and POSTs a submission missing the address step or with a forged `Price` | Server full-schema validation returns `400 VALIDATION_FAILED` with `Details: [{ Field: "Street", Code }]`; the wizard opens the address step; `Price` is not in the schema, is stripped and recomputed on the server |
| Draft id of another user or tenant in the URL | Draft load is owner- and tenant-scoped: `404 DRAFT_NOT_FOUND`; the wizard starts fresh |
| User presses browser Back on step 3 | Goes to step 2 with all values kept; no validation error shown |
| User changes the plan on step 1 after filling the add-ons on step 3 | Add-ons no longer valid for the new plan are cleared with a notice; step 3 is marked incomplete |
| Text fields at 10× the expected length, or 5,000 characters pasted | Each field has a schema max length; the step shows the error; the draft save rejects oversized data (`400 VALIDATION_FAILED`, `too_big` on `Data`) |
| Autosave fails while offline | Values stay in the form and in memory; status "Not saved"; retries on reconnect with the same `Version` |
| Price changed on the server between the review step and submit | Server returns `409 PRICE_CHANGED` with the new total; the review step shows it and asks to confirm |
| Data at 100×: a 12-step wizard with 300 fields and a 200-line items step | Each step renders only its fields; the items step virtualises rows past 100; validation runs per step, not the whole schema on every keystroke |
| Twice / parallel: Submit clicked twice, or wizard open in two tabs | Double click: one record by idempotency key. Second tab (its own key): the draft is already `Submitted`, so its submit returns `200` with the same `SubmittedRecordId` and its autosave gets `409 DRAFT_SUBMITTED`; still one record |

## Example — Standard, Next.js + react-hook-form + Zod

```tsx
const Steps = [
  { Id: "company", Fields: ["CompanyName", "TaxId"] },
  { Id: "address", Fields: ["Governorate", "City", "Street"] },
  { Id: "plan", Fields: ["PlanId", "Seats"] },
  { Id: "review", Fields: [] },
] as const satisfies ReadonlyArray<{ Id: string; Fields: ReadonlyArray<keyof Onboarding> }>

type StepId = (typeof Steps)[number]["Id"]

export function OnboardingWizard({ Draft }: { Draft: { Id: string; Version: number; Data: Partial<Onboarding> } }) {
  const Form = useForm<Onboarding>({ resolver: zodResolver(OnboardingSchema), defaultValues: Draft.Data, mode: "onTouched" })
  const Params = useSearchParams()
  const Router = useRouter()
  const [IdempotencyKey, SetIdempotencyKey] = useState(() => crypto.randomUUID())
  const FirstIncomplete = Steps.findIndex((S) => S.Fields.some((F) => !OnboardingSchema.shape[F].safeParse(Form.getValues(F)).success))
  const Requested = Steps.findIndex((S) => S.Id === Params.get("Step"))
  const Index = Requested === -1 || (FirstIncomplete !== -1 && Requested > FirstIncomplete) ? Math.max(FirstIncomplete, 0) : Requested
  const Step = Steps[Index]
  const HeadingRef = useRef<HTMLHeadingElement>(null)

  useEffect(() => {
    if (Params.get("Step") !== Step.Id) Router.replace(`?Step=${Step.Id}`)
    HeadingRef.current?.focus()
  }, [Step.Id, Params, Router])

  useDraftAutosave(Draft, Form.watch, 800)

  const Next = async () => {
    if (await Form.trigger([...Step.Fields])) Router.push(`?Step=${Steps[Index + 1].Id}`)
  }
  const Submit = Form.handleSubmit(async (Values) => {
    const Result = await PostJson<SubmitResult>("/api/onboarding", Values, { "Idempotency-Key": IdempotencyKey })
    if (!Result.Success) {
      SetIdempotencyKey(crypto.randomUUID())
      const Details = Result.Error.Details ?? []
      Details.forEach((D) => Form.setError(D.Field as keyof Onboarding, { type: "server", message: T(D.Code) }))
      if (!Details.length) Form.setError("root", { message: T(Result.Error.Code) })
      const ErrorStep = Steps.findIndex((S) => Details.some((D) => (S.Fields as ReadonlyArray<string>).includes(D.Field.split(".")[0])))
      if (ErrorStep !== -1) Router.push(`?Step=${Steps[ErrorStep].Id}`)
      return
    }
    Router.replace(`/onboarding/done?Id=${Result.Data.Id}`)
  })

  return (
    <FormProvider {...Form}>
      <ol aria-label={T("Progress")}>{Steps.map((S, I) => <li key={S.Id} aria-current={I === Index ? "step" : undefined}>{T(`Step.${S.Id}`)}</li>)}</ol>
      <h2 ref={HeadingRef} tabIndex={-1}>{T("StepOf", { N: Index + 1, Total: Steps.length })}: {T(`Step.${Step.Id}`)}</h2>
      <StepView Id={Step.Id as StepId} />
      {Index > 0 && <button type="button" onClick={() => Router.push(`?Step=${Steps[Index - 1].Id}`)}>{T("Back")}</button>}
      {Step.Id === "review"
        ? <button type="button" disabled={Form.formState.isSubmitting} onClick={Submit}>{T("Submit")}</button>
        : <button type="button" onClick={Next}>{T("Next")}</button>}
    </FormProvider>
  )
}
```

`SubmitResult` follows `backend/api/error-format.md` (`{ Success, Data }` or `{ Success: false, Error: { Code, Details } }`); a project with its own error shape maps it the same way. Non-field errors (`409 PRICE_CHANGED`, `409 DRAFT_SUBMITTED`) land in the form-level alert. `OnboardingSchema` is a `z.object` from the shared package (`forms.md`). Other stacks: Formik or TanStack Form keep the same one-instance, per-step-trigger, URL-step rules.

## Verify

- [ ] `[M]` Fill step 1, go to step 3, press Back twice: step 1 values are intact.
- [ ] `[M]` POST the final payload with a step's fields removed: 400 with that step; nothing created.
- [ ] `[S]` Open `?Step=review` in a fresh session: redirected to the first incomplete step.
- [ ] `[S]` Change the plan after choosing add-ons: invalid add-ons cleared, step marked incomplete.
- [ ] `[S]` Screen reader announces "Step 2 of 4" on each step change; focus lands on the heading.
- [ ] `[A]` Submit a path the branching graph does not allow: the server rejects it.

## Pitfalls

- **One form per step** → values lost on Back, merged by hand at the end → one instance.
- **Validating the whole schema on Next** → errors for steps not seen yet → `trigger` the step's fields.
- **Step only in component state** → browser Back leaves the wizard, refresh restarts → step in the URL.
- **Trusting the client's review totals** → tampered price → server recomputes.

## Related

`frontend/forms.md` · `backend/workflows/drafts-autosave.md` · `frontend/accessibility.md` · `frontend/payment-return-ui.md` · `backend/reliability/idempotency.md` · `domains/saas/tenant-onboarding.md`
