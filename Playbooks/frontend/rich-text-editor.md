# Rich text editor

- **Situation:** a formatted text field in the browser: product or job descriptions, announcements, email templates edited by admins, knowledge-base articles, "paste from Word brings strange fonts", "images pasted as huge base64", "the editor breaks hydration in Next.js", Arabic and English paragraphs in one text, the editor bundle making the page heavy.
- **Skip when:** plain text is enough (a notes field: `<textarea>` rendered as text), or comments with mentions (`frontend/comments-ui.md`). Server-side sanitising, the tag allowlist, stored `BodyHtml` and `SanitizerVersion`: `security/xss-user-content.md`; this file covers the editor in the browser.
- **Decision:** one editor (TipTap by default) loaded only on the client and only when editing, with extensions limited to the server's tag allowlist so the schema itself drops everything else on paste; it saves the editor's JSON (`editor.getJSON()`) as the source, the server validates the JSON, renders it to HTML and sanitises it, and every read-only view shows the stored sanitised HTML, never a live editor. Images go through the upload flow and are inserted by file id; links pass the same scheme allowlist. The project's editor and toolbar win over the defaults below; server-side validation and sanitising stay absolute.

## Levels

| Level | Pick when |
|---|---|
| Minimum | Bold, italic, lists, links; JSON source; server sanitising |
| Standard | Headings, images through uploads, autosave drafts, character limit, RTL paragraphs, accessible toolbar |
| Advanced | Tables, templates with merge fields, real-time co-editing (Yjs), version history |

## Rules

### Minimum — always, never cut

- Enable only extensions whose output the server allowlist keeps (`p br strong em u s a ul ol li blockquote code pre h2 h3` by default). An extension that emits other tags (colour, font, iframe embeds, raw HTML) is not installed.
- Save `editor.getJSON()` as the source. The API validates it against a schema of allowed node and mark types, nesting depth (at most 20) and size, then renders and sanitises (`security/xss-user-content.md`); a client never sends HTML that is stored as is.
- Read-only screens render the stored `BodyHtml` (`dangerouslySetInnerHTML` only with that column); they never mount an editor to display content.
- Links: the link dialog accepts `http`, `https` and `mailto` only (`SafeHref`), sets `rel="noopener noreferrer nofollow ugc"`; the server re-checks.
- No base64 images: the Image node is off by default; when enabled, an image is first uploaded through `frontend/file-upload-ui.md` and the node stores our file URL or id; pasted or dropped data URLs are refused with a message.
- A character limit on the client (the CharacterCount extension with `limit`) matching the server cap (default 50,000), with the remaining count shown near the limit.

### Standard — adds

- Load the editor with `next/dynamic` (`ssr: false`) inside a client component and create it with `immediatelyRender: false`, so server HTML and the first client render match; show a skeleton of the field meanwhile.
- RTL: the editable root has `dir="auto"` and paragraphs use `unicode-bidi: plaintext` with `text-align: start`, so each paragraph aligns by its own first strong letter; the toolbar follows the page `dir`.
- Toolbar is `role="toolbar"` with an `aria-label`; each button has a label in the UI language and `aria-pressed` from `editor.isActive(…)`; keyboard shortcuts (Ctrl+B, Ctrl+I) keep working; the editor has `aria-label` or `aria-labelledby` from its visible label.
- Paste: the schema removes unknown formatting; add `transformPastedHTML` only to strip Office junk (`<o:p>`, `mso-` styles) before parsing, never to allow more.
- Long content autosaves a draft debounced (800 ms) with `Version` (`backend/workflows/drafts-autosave.md`); the status shows Saving, Saved or Not saved; leaving with unsaved changes prompts.
- Edits carry `Version`; a `409 EDIT_CONFLICT` shows the other version read-only beside the user's and never overwrites silently.

### Advanced — adds

- Merge fields (`{{CustomerName}}`) are atom nodes chosen from a server list, rendered by the server at send time and escaped (`backend/workflows/document-templates-merge.md`); typed braces stay text.
- Co-editing with Yjs: the collaboration server authenticates each document by session and tenant; the stored source is still re-validated and sanitised on save.

## Edge cases

| Case | Expected behaviour |
|---|---|
| Paste from Word with fonts, colours and tables | Only allowed marks and nodes survive (bold, lists, paragraphs); fonts, colours and unsupported tables are dropped by the schema |
| Paste or drop an image as a data URL | Without the Image node the schema drops it; with Image enabled, the paste and drop handler refuses `data:` sources with "upload images with the image button"; no base64 enters the JSON either way |
| Link dialog given `javascript:alert(1)` or `//evil.com` | Rejected in the dialog; a crafted request with the same href is dropped by the server sanitiser |
| Attacker posts JSON with an `iframe` node, 500-level nesting or 60,000 characters of text to the API | `400 VALIDATION_FAILED` from the JSON schema before rendering; nothing stored |
| Attacker loads or saves another tenant's article id in the editor | Load and save are tenant-scoped: `404` |
| Old rows stored only as HTML | Loaded with `setContent(Html)`, which parses through the same schema; the next save stores JSON |
| Arabic paragraph followed by an English paragraph | Each aligns to its own start; mixed words inside a line keep bidi order |
| Network drops during autosave | Status "Not saved", content kept in the editor; retry on reconnect with the same `Version` |
| Data at 100×: a page listing 50 product descriptions | 50 stored `BodyHtml` blocks, no editor instances; the editor chunk loads only when Edit is clicked |
| Twice / parallel: Save double-clicked, or the article open in two tabs | One request per save (pending guard); the second tab's save gets `409 EDIT_CONFLICT` |

## Example — Standard, Next.js + TipTap

```tsx
"use client"

import { useEditor, useEditorState, EditorContent, type Editor as TipTapEditor } from "@tiptap/react"
import StarterKit from "@tiptap/starter-kit"
import { CharacterCount } from "@tiptap/extensions"

export function RichTextEditor({ Initial, OnChange, LabelId, Limit = 50_000 }: RichTextEditorProps) {
  const Editor = useEditor({
    immediatelyRender: false,
    extensions: [
      StarterKit.configure({
        heading: { levels: [2, 3] },
        horizontalRule: false,
        link: { openOnClick: false, autolink: true, HTMLAttributes: { rel: "noopener noreferrer nofollow ugc", target: "_blank" } },
      }),
      CharacterCount.configure({ limit: Limit }),
    ],
    content: Initial,
    editorProps: {
      attributes: { dir: "auto", "aria-labelledby": LabelId, class: "prose min-h-40 rounded-md border p-3 [&_p]:[unicode-bidi:plaintext] [&_p]:text-start focus-visible:ring-2" },
      transformPastedHTML: (Html) => Html.replace(/<o:p>.*?<\/o:p>/gs, "").replace(/\s?mso-[^;"]+;?/g, ""),
    },
    onUpdate: ({ editor }) => OnChange(editor.getJSON()),
  })
  const Active = useEditorState({ editor: Editor, selector: ({ editor }) => ({ Bold: editor?.isActive("bold") ?? false }) })
  if (!Editor) return <div className="h-40 animate-pulse rounded-md border" aria-hidden="true" />
  return (
    <div>
      <div role="toolbar" aria-label={Labels.Formatting} className="flex gap-1">
        <button type="button" aria-label={Labels.Bold} aria-pressed={Active?.Bold ?? false} onClick={() => Editor.chain().focus().toggleBold().run()}>B</button>
        <button type="button" aria-label={Labels.Link} onClick={() => AskLink(Editor)}><LinkIcon aria-hidden="true" /></button>
      </div>
      <EditorContent editor={Editor} />
    </div>
  )
}

export function AskLink(Editor: TipTapEditor) {
  const Raw = window.prompt(Labels.EnterLink)
  if (Raw === null) return
  if (Raw.trim() === "") return Editor.chain().focus().extendMarkRange("link").unsetLink().run()
  const Url = SafeHref(Raw.trim())
  if (!Url) return ShowError(Labels.LinkNotAllowed)
  Editor.chain().focus().extendMarkRange("link").setLink({ href: Url }).run()
}
```

```tsx
"use client"

import dynamic from "next/dynamic"

export const RichTextEditorLazy = dynamic(() => import("./RichTextEditor").then((M) => M.RichTextEditor), { ssr: false, loading: () => <div className="h-40 animate-pulse rounded-md border" aria-hidden="true" /> })
```

TipTap 3 (checked on 3.35): Link and Underline are inside StarterKit, CharacterCount is in `@tiptap/extensions`, and `useEditor` no longer re-renders on every transaction, so toolbar state comes from `useEditorState`. TipTap 2 uses `@tiptap/extension-link` and `@tiptap/extension-character-count` as separate extensions. Cancelling the link prompt changes nothing; an empty value removes the link; a refused scheme shows an error instead of silently unlinking. `SafeHref` is from `security/xss-user-content.md`; a real project replaces `window.prompt` with a dialog (`frontend/modals-dialogs.md`). The server turns the JSON into HTML with `generateHTML` from `@tiptap/html` (its Node entry needs no DOM) and the same extension list, then `sanitizeHtml(…, Policy)`. Other stacks: Lexical (`$generateHtmlFromNodes` on the server) and Quill follow the same split.

## Verify

- [ ] `[M]` Paste a Word document with colours and an image: only allowed formatting remains, no `data:` in the saved JSON.
- [ ] `[M]` Post an `iframe` node and a `javascript:` link straight to the API: `400` or dropped, never stored as HTML.
- [ ] `[M]` Read-only pages contain no editor instance (React DevTools) and render `BodyHtml`.
- [ ] `[S]` Reload the edit page: no hydration warning; the editor chunk is absent from pages without editing.
- [ ] `[S]` Type an Arabic paragraph then an English one: each aligns to its own start.
- [ ] `[A]` Two users co-editing see each other's changes; a third user from another tenant cannot join the document.

## Pitfalls

- **Extensions the sanitiser strips** → users format text that disappears after save → install only what the allowlist keeps.
- **Storing client HTML** → any API caller stores scripts → JSON source, server render and sanitise.
- **Editor for read-only display** → heavy pages, accidental edits → stored HTML.
- **Base64 images in content** → megabyte rows, slow lists → upload flow.

## Related

`security/xss-user-content.md` · `frontend/file-upload-ui.md` · `frontend/comments-ui.md` · `frontend/web-performance.md` · `backend/workflows/drafts-autosave.md` · `backend/workflows/document-templates-merge.md` · `frontend/rtl-i18n.md`
