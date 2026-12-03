# XML input: XXE and entity bombs

- **Situation:** importing XML (bank statements in camt.053, supplier catalogues, e-invoice or ERP files, product feeds, sitemaps), SAML single sign-on, SOAP integrations with government or bank systems, SVG or DOCX/XLSX uploads (zipped XML), RSS, a pentest finding about XXE or "billion laughs".
- **Skip when:** the app never parses XML from outside (JSON only). SVG and office uploads as files: `security/file-upload-attacks.md`; zip handling: `security/path-traversal-zip-slip.md`; outbound fetches: `security/ssrf.md`.
- **Decision:** untrusted XML is parsed only after a check that rejects any `<!DOCTYPE` or `<!ENTITY`, by a parser that expands only the five predefined XML entities (custom entities cannot exist once DTDs are refused) and has no network or file access, under a size and depth limit, in a job for anything large; SAML is never hand-parsed or hand-verified, it goes through a maintained library with signature checks on the asserted elements. Codes and limits are defaults when the project has none; DTD rejection and no external resolution stay absolute.

## Levels

| Level | Pick when |
|---|---|
| Minimum | Any XML from users, partners or providers |
| Standard | Production imports and SOAP: streaming parse in a job, schema validation, limits from settings |
| Advanced | SAML SSO, signed XML from governments or banks, high-volume feeds: isolated parser workers, signature-wrapping tests |

## Rules

### Minimum — always, never cut

- Reject before parsing: a document containing `<!DOCTYPE` or `<!ENTITY` (case-insensitive, after the XML declaration and comments) is `400 XML_DTD_FORBIDDEN`. Legitimate feeds, bank statements and SOAP bodies do not need a DTD.
- Parser options: `fast-xml-parser` with `processEntities: true` (safe only because DOCTYPE was rejected first; with `false`, `A &amp; B` arrives as the literal `A &amp; B`) and `htmlEntities: false`; never `libxmljs` with `noent: true` or `dtdload: true`; no XInclude; no parser that fetches URLs.
- Size limit before parsing (default 10 MB from `SystemSettings`, raw body over the limit is `413`), depth limit 64, and a cap on element count; parse errors are `400 XML_INVALID` without the parser's message (it can echo file contents).
- Parsed values are treated like any input: validated with a Zod schema after parsing, ids resolved through the tenant (`security/idor-object-access.md`), amounts converted to minor units (`backend/data/money.md`).
- XML in uploads is never parsed by a tool that resolves external resources: SVG is sanitised or rasterised (`security/file-upload-attacks.md`); DOCX/XLSX are read with maintained libraries, never with a custom DOM parse of their parts.
- SAML: a maintained library (`@node-saml/node-saml` or the identity provider's SDK), signature required on the assertion or response, the asserted values read only from the signed element, `InResponseTo`, `Audience`, `Destination` and time conditions checked, one-time assertion ids stored to block replay.

### Standard — adds

- Imports over 1 MB parse as a stream in a job (`backend/files/import-export.md`), with element-count and time limits.
- Validate against the partner's XSD where they publish one, using a validator that does not fetch schema URLs (schemas are local files).
- SOAP clients: build requests from templates with escaped values; never concatenate XML strings with user text.
- Log `Xml.DtdRejected` as a security event with tenant and source (`security/security-events.md`).

### Advanced — adds

- Parsing runs in a worker with no network access and a memory cap, so a parser bug cannot reach internal services or exhaust the API process.
- SAML signature-wrapping tests: a valid signed assertion plus an injected unsigned one must sign in nobody.

## Edge cases

| Case | Expected behaviour |
|---|---|
| Upload with `<!DOCTYPE x [<!ENTITY f SYSTEM "file:///etc/passwd">]>` | `400 XML_DTD_FORBIDDEN` before the parser runs; event logged |
| Billion laughs: nested internal entities expanding to gigabytes | Same `400 XML_DTD_FORBIDDEN`; never expanded |
| `<!DOCTYPE` hidden after a comment or in lower case | The check scans the prolog case-insensitively; rejected |
| A UTF-16 encoded document | Decoded with its declared or BOM encoding before the check, so the check sees the real text; unsupported encodings are `400 XML_INVALID` |
| 5,000 levels of nested elements | Depth limit 64 hit; `400 XML_INVALID`, no stack overflow |
| Malformed XML whose parser error quotes a line of the file | Client sees only `400 XML_INVALID`; the parser message goes to our logs, truncated |
| Bank statement XML lists an account id belonging to another tenant | Resolved through the caller's tenant; not found, reported as a row error, nothing posted |
| SAML response with a signed assertion plus an unsigned injected assertion for `admin@` | The library reads only the signed element; sign-in as the signed subject or rejected, never as `admin@` |
| SAML assertion replayed within its validity window | Assertion id already stored; `401 AUTH_INVALID` |
| Data at 100×: a 200 MB product feed every hour | Streamed in a job, 1,000 rows per upsert; memory flat; the size limit for feeds comes from settings |
| Twice / parallel: the same statement file imported twice at once | The import row's partial unique index rejects the second (`409`); statement lines upsert on their bank reference |

## Example — Standard, Bun + fast-xml-parser

```ts
const DTD_PATTERN = /<!\s*(DOCTYPE|ENTITY)/i

const Parser = new XMLParser({
  ignoreAttributes: false,
  processEntities: true,
  htmlEntities: false,
  allowBooleanAttributes: false,
  parseTagValue: false,
  parseAttributeValue: false,
})

export function ParseUntrustedXml(Bytes: Uint8Array, MaxBytes: number) {
  if (Bytes.byteLength > MaxBytes) throw new AppError("PAYLOAD_TOO_LARGE", 413)
  const Text = DecodeXml(Bytes)
  if (DTD_PATTERN.test(Text)) throw new AppError("XML_DTD_FORBIDDEN", 400)
  if (MaxDepth(Text) > 64) throw new AppError("XML_INVALID", 400)
  const Valid = XMLValidator.validate(Text)
  if (Valid !== true) {
    Logger.warn({ Line: Valid.err.line, Code: Valid.err.code }, "xml invalid")
    throw new AppError("XML_INVALID", 400)
  }
  return Parser.parse(Text)
}

export function ParseBankStatement(Bytes: Uint8Array) {
  const Doc = ParseUntrustedXml(Bytes, GetSetting("Imports.XmlMaxBytes"))
  return Camt053Schema.parse(Doc)
}
```

Checked on fast-xml-parser 4.5 and 5.12: these options exist with this meaning, `&amp;`/`&lt;` are decoded, but numeric references such as `&#65;` stay literal, so decode them in the Zod transform if a partner sends them. `parseTagValue: false` keeps every value a string, so `"0012"` and long account numbers are not turned into numbers; the Zod schema converts what it needs. `DecodeXml` honours the BOM and the declared encoding and rejects anything else. `MaxDepth` counts open and close tags in one linear pass. The whole-text check makes the DTD test independent of parser defaults that may change between versions.

Other stacks: Java `DocumentBuilderFactory` with the feature `http://apache.org/xml/features/disallow-doctype-decl` set to true; Python `defusedxml`; .NET `XmlReaderSettings { DtdProcessing = DtdProcessing.Prohibit }`; PHP with libxml 2.9+ is safe by default, never pass `LIBXML_NOENT`.

## Verify

- [ ] `[M]` The classic XXE payload, a billion-laughs payload and a lower-case `<!doctype` all return 400 `XML_DTD_FORBIDDEN`.
- [ ] `[M]` `grep -rnE "noent|dtdload" src/` finds nothing, and every `XMLParser` call site goes through `ParseUntrustedXml`.
- [ ] `[M]` A field `Tom &amp; Jerry` is stored as `Tom & Jerry`.
- [ ] `[M]` A malformed file returns 400 without any of its content in the response.
- [ ] `[S]` A 100 MB feed imports in a job with flat memory.
- [ ] `[A]` The SAML signature-wrapping test fails to sign in the injected subject; a replayed assertion is rejected.

## Pitfalls

- **Trusting the parser's default to ignore external entities** → a version or option change re-enables them → reject DTDs before parsing.
- **Returning the parser error to the user** → error-based XXE and file disclosure → generic code, details in logs.
- **Hand-verifying a SAML signature then reading the first assertion** → signature wrapping → maintained library, signed element only.

## Related

`backend/files/import-export.md` · `security/file-upload-attacks.md` · `security/ssrf.md` · `backend/auth/oauth.md` · `domains/accounting/bank-reconciliation.md`
