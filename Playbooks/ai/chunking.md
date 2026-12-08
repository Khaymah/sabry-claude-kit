# Chunking documents for retrieval

- **Situation:** "how should we split the documents for RAG", chunk size and overlap, "the answer was cut in half between two chunks", tables and lists in PDFs, Arabic sentence splitting, page numbers for citations, repeated headers and footers, "we changed the chunker, now what".
- **Skip when:** documents are short enough to embed whole (a FAQ entry, a product), as in `ai/semantic-search.md`. Storage, tenant filter and re-index transactions: `ai/rag.md`; getting text out of scans: `ai/ocr-arabic-documents.md`.
- **Decision:** one deterministic, versioned `ChunkDocument` function turns a document's pages into chunks by structure first (sections, paragraphs, table rows, sentences) and size second (default 300–500 tokens, 10–15% overlap, hard cap below the embedding model's input limit), prefixes each chunk with the document title and heading path, keeps page numbers, and stores `ChunkerVersion` inside each chunk's `ContentHash`, so unchanged chunks keep their vectors and a chunker change is a planned full re-chunk. Sizes, caps and names are defaults when the project has none; the eval set decides changes; tenant scoping and no silent truncation are absolute.

## Levels

| Level | Pick when (this topic's own triggers, on top of `INDEX.md`) |
|---|---|
| Minimum | Any RAG corpus: structure-then-size splitting, title and heading prefix, hard size cap, page numbers, deterministic output |
| Standard | Real documents: tables and lists handled, boilerplate removal, Arabic sentence rules, hash-based reuse, per-document caps |
| Advanced | Large or varied corpora: per-type chunkers (contracts, spreadsheets, transcripts), chunk quality metrics, chunker A/B through evals |

## Rules

### Minimum — always, never cut

- Split by structure first: headings and sections, then paragraphs, then sentences; only a single sentence longer than the cap is split by size. Never cut inside a word or a number.
- Target 300–500 tokens with 10–15% overlap at sentence boundaries; the hard cap stays below the embedding model's input limit. Some embedding APIs truncate over-long input silently: check the provider's setting and enforce the cap ourselves.
- Each chunk stores `Content` (original text) and `Context` (document title + heading path, e.g. `دليل الموظفين › الإجازات › الإجازة السنوية`); the embedded text is `Context` + `Content`, so "the limit is 21 days" keeps its subject.
- Each chunk keeps `PageFrom` and `PageTo` (and section anchor for HTML) so citations can point to a page (`ai/citations-grounding.md`).
- The function is pure and deterministic: the same input and `ChunkerVersion` give the same chunks; `ContentHash` = hash of `ChunkerVersion`, `Context` and `Content`.
- Input is bounded before chunking: the upload limit (`backend/files/uploads.md`) and a cap on chunks per document (default 2,000); over it → the document is `TooLarge` and the user told, never a partial index.
- Chunk text is data: HTML is converted to text (no scripts, styles or hidden elements carried over), and instructions inside it get no authority (`ai/prompt-injection.md`).

### Standard — adds

- Arabic sentence ends: `.` `؟` `?` `!` `؛` and line breaks between paragraphs; the Arabic comma `،` is not a boundary. Abbreviations and decimals (`3.5`, `٣٫٥`) do not end a sentence.
- Tables stay whole when under the cap; larger tables split by row groups with the header row repeated in each chunk. A list stays with its lead-in sentence.
- Boilerplate removal before chunking: a line that repeats on more than half of the pages (letterhead, footer, page number) is dropped from chunk text but kept in the page record.
- Fragments under ~50 tokens merge with the next chunk in the same section; a section that is only a heading merges into its first child.
- Reuse by hash: after re-chunking an edited document, a new chunk whose `ContentHash` exists in the old set keeps its embedding; only new hashes are embedded (`ai/rag.md` replaces the set in one transaction).
- `ChunkerVersion` change: re-chunk all documents in a background job into a shadow set, run the eval set, then swap (`ai/rag.md` Advanced, `backend/data/data-backfills.md`).

### Advanced — adds

- Per-type chunkers: contracts split by numbered clause (`البند الخامس`, `5.2`), spreadsheets by row groups with headers, transcripts by speaker turn with timestamps.
- Metrics per document type: chunk size distribution, share of chunks at the cap, share of answers citing a chunk; outliers reviewed.
- Two chunkers compared on the eval set (recall@8 and answer quality) before switching (`ai/evals.md`).

## Edge cases

| Case | Expected behaviour |
|---|---|
| A 3,000-token paragraph with no headings | Split at sentence ends into chunks under the cap with overlap; no mid-sentence cuts |
| A single "sentence" of 4,000 tokens (a pasted list without punctuation) | Split at line breaks, then by size at word boundaries as the last resort; every piece under the cap |
| A 300-row price table | Row groups of the size target, each with the header row repeated; a row is never split |
| Each page has the same letterhead and "صفحة ٣ من ٢٠" footer | Removed from chunk text by the repeat rule; not embedded 20 times |
| Scanned PDF with no text layer | Not chunked; `NO_TEXT` until OCR produces pages (`ai/ocr-arabic-documents.md`) |
| Document edited: one paragraph changed in a 200-chunk file | Re-chunk; about 1–3 hashes are new; only those are embedded; the rest keep their vectors |
| `3.5%` and `٣٫٥٪` inside a sentence | Not treated as sentence ends; the number stays in one chunk |
| User uploads a 40 MB text file to burn embedding budget | Upload limit and the 2,000-chunk cap stop it; over → `TooLarge`; the tenant's AI budget is checked before embedding (`ai/cost-limits.md`) |
| Data at 100×: a 900-page manual | Chunked in a job page by page with a streaming reader; memory bounded; chunks inserted in batches of 500 inside the replace transaction |
| Twice / parallel: two chunk jobs for the same document version | Advisory lock per document id (`ai/rag.md`); the second exits; one chunk set exists |
| Another tenant's `DocumentId` passed to the re-index route | Loaded with the tenant filter → `404`; no job enqueued |

## Example — Standard, Bun + Hono + Drizzle

```ts
export const ChunkerVersion = "v3"
const SentenceEnd = /(?<=[.؟?!؛])\s+(?=\S)|\n{2,}/u

export function ChunkDocument(Doc: { Title: string; Pages: { Number: number; Blocks: TBlock[] }[] }, MaxTokens = 500, Overlap = 60) {
  const Chunks: TChunkDraft[] = []
  const Path: string[] = []
  let Pending: { Text: string; Page: number }[] = []
  let Carried = 0
  const Fits = (Piece: string) => Tokens(Pending) + EstimateTokens(Piece) <= MaxTokens
  const Flush = () => {
    if (Pending.length <= Carried) return
    const Content = Pending.map((B) => B.Text).join(" ").trim()
    const Context = [Doc.Title, ...Path].join(" › ")
    Chunks.push({ Context, Content, PageFrom: Pending[0].Page, PageTo: Pending[Pending.length - 1].Page, ContentHash: Sha256(`${ChunkerVersion}\n${Context}\n${Content}`) })
    Pending = TailForOverlap(Pending, Overlap)
    Carried = Pending.length
  }
  for (const Page of Doc.Pages) {
    for (const Block of Page.Blocks) {
      if (Block.Kind === "Heading") { Flush(); Pending = []; Carried = 0; Path.splice(Block.Level - 1, Infinity, Block.Text); continue }
      const Pieces = Block.Kind === "Table" ? TableRowGroups(Block, MaxTokens) : SplitSentences(Block.Text, SentenceEnd, MaxTokens)
      for (const Piece of Pieces) {
        if (!Fits(Piece)) Flush()
        if (!Fits(Piece)) { Pending = []; Carried = 0 }
        Pending.push({ Text: Piece, Page: Page.Number })
      }
    }
  }
  Flush()
  if (Chunks.length > 2_000) throw new AppError("DOCUMENT_TOO_LARGE", 422)
  return MergeTinyChunks(Chunks, 50)
}
```

`EstimateTokens` uses a characters-per-token ratio measured on a sample of the tenant's corpus with the embedding provider's own counter, with a 20% safety margin; Arabic gets its own ratio. `SplitSentences` treats a decimal or abbreviation dot as part of the sentence and splits an over-long sentence at line breaks, then words. `TailForOverlap` keeps whole sentences up to the overlap; a chunk is never made of carried overlap alone, and the overlap is dropped when it and the next piece would pass the cap. `MergeTinyChunks` merges only while the result stays under the cap and recomputes `ContentHash` for every merged chunk. `MaxTokens` covers `Content`; the embedding cap is checked on `Context` + `Content`. Boilerplate lines are removed before `ChunkDocument` runs. The job catches `DOCUMENT_TOO_LARGE`, sets the document `TooLarge` and keeps its previous chunks untouched. The job runs this, then `ReplaceChunks` of `ai/rag.md`, embedding only hashes not already stored.

Other stacks: library splitters (LangChain, LlamaIndex) are fine as the sentence or markdown splitter inside this function; the prefix, page numbers, version-in-hash and caps stay ours.

## Verify

- [ ] `[M]` Running `ChunkDocument` twice on the same input gives identical hashes.
- [ ] `[M]` No chunk exceeds the cap (property test over random documents, Arabic and English).
- [ ] `[M]` Every chunk has `PageFrom` and a `Context` that starts with the title.
- [ ] `[S]` Editing one paragraph re-embeds at most 3 chunks.
- [ ] `[S]` A repeated footer appears in zero chunks.
- [ ] `[A]` Recall@8 for the new chunker version is at least the old one's on the eval set.

## Pitfalls

- **Fixed 1,000-character windows** → cut sentences and tables, subjectless chunks → structure first, title and heading prefix.
- **Relying on the provider to reject long input** → silent truncation, the end of each chunk never searchable → our own cap.
- **Chunker change without a version** → mixed old and new chunks, hashes never match → version in the hash, shadow re-chunk.
- **Hashing with `ChunkIndex`** → one inserted paragraph re-embeds the whole document → hash content only.
- **Splitting on `،`** → Arabic fragments with no meaning → sentence ends only.

## Related

`ai/rag.md` · `ai/ocr-arabic-documents.md` · `ai/citations-grounding.md` · `ai/hybrid-search-rerank.md` · `ai/semantic-search.md` · `backend/files/uploads.md` · `backend/data/data-backfills.md` · `ai/evals.md`
