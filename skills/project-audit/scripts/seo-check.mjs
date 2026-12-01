#!/usr/bin/env node
const UserAgent = "Mozilla/5.0 (compatible; seo-check/1.0)"
const MinServerText = 200

function DecodeEntities(Text) {
  return Text.replace(/&#x([0-9a-f]+);/gi, (_, H) => String.fromCodePoint(parseInt(H, 16))).replace(/&#(\d+);/g, (_, D) => String.fromCodePoint(Number(D))).replace(/&amp;/g, "&").replace(/&quot;/g, '"').replace(/&#39;/g, "'").replace(/&lt;/g, "<").replace(/&gt;/g, ">").replace(/&nbsp;/g, " ")
}

function ParseAttrs(Tag) {
  const Attrs = {}
  const Pattern = /([\w:-]+)\s*=\s*(?:"([^"]*)"|'([^']*)'|([^\s>]+))/g
  for (const M of Tag.matchAll(Pattern)) Attrs[M[1].toLowerCase()] = DecodeEntities(M[2] ?? M[3] ?? M[4] ?? "")
  return Attrs
}

function Tags(Html, Name) {
  return [...Html.matchAll(new RegExp(`<${Name}\\b[^>]*>`, "gi"))].map((M) => ParseAttrs(M[0]))
}

function MetaContent(Metas, Key) {
  const Found = Metas.find((M) => (M.name || M.property || "").toLowerCase() === Key)
  return Found ? Found.content ?? "" : null
}

function ServerText(Html) {
  return DecodeEntities(
    Html.replace(/<(script|style|noscript|template|svg)\b[\s\S]*?<\/\1>/gi, " ")
      .replace(/<head\b[\s\S]*?<\/head>/i, " ")
      .replace(/<[^>]+>/g, " ")
  ).replace(/\s+/g, " ").trim()
}

function IsAbsolute(Url) {
  return /^https?:\/\//i.test(Url || "")
}

function SameUrl(A, B) {
  const Norm = (U) => {
    try {
      const P = new URL(U)
      return `${P.protocol}//${P.host.toLowerCase()}${decodeURI(P.pathname).replace(/\/+$/, "") || ""}${P.search}`
    } catch {
      return U
    }
  }
  return Norm(A) === Norm(B)
}

async function Get(Url) {
  const Response = await fetch(Url, { headers: { "user-agent": UserAgent, accept: "text/html,application/xhtml+xml,*/*" }, redirect: "follow" })
  return { Status: Response.status, FinalUrl: Response.url, Redirected: Response.redirected, Headers: Response.headers, Body: await Response.text() }
}

function CheckHtml(Html, { Status = 200, FinalUrl = "", RobotsHeader = "" } = {}) {
  const Results = []
  const Add = (Check, Level, Value) => Results.push({ Check, Level, Value })
  Add("HTTP status", Status === 200 ? "pass" : "fail", String(Status))

  const Metas = Tags(Html, "meta")
  const RobotsMeta = MetaContent(Metas, "robots") || ""
  const Robots = `${RobotsMeta} ${RobotsHeader}`.toLowerCase()
  Add("Indexable", Robots.includes("noindex") ? "fail" : "pass", Robots.trim() || "no robots directive")

  const HtmlTag = Tags(Html, "html")[0] || {}
  const Lang = HtmlTag.lang || ""
  Add("html lang", Lang ? "pass" : "fail", Lang || "missing")
  if (/^(ar|he|fa|ur)\b/i.test(Lang)) Add("html dir", (HtmlTag.dir || "").toLowerCase() === "rtl" ? "pass" : "fail", HtmlTag.dir || "missing")

  const TitleMatch = Html.match(/<title\b[^>]*>([\s\S]*?)<\/title>/i)
  const Title = TitleMatch ? DecodeEntities(TitleMatch[1]).replace(/\s+/g, " ").trim() : ""
  Add("title", !Title ? "fail" : Title.length < 10 || Title.length > 65 ? "warn" : "pass", Title ? `${Title.length} chars: ${Title}` : "missing")

  const Description = (MetaContent(Metas, "description") || "").trim()
  Add("meta description", !Description ? "fail" : Description.length < 50 || Description.length > 170 ? "warn" : "pass", Description ? `${Description.length} chars` : "missing")

  const H1Count = (Html.match(/<h1\b/gi) || []).length
  Add("h1", H1Count === 1 ? "pass" : H1Count === 0 ? "fail" : "warn", `${H1Count} found`)

  const Canonical = (Tags(Html, "link").find((L) => (L.rel || "").toLowerCase().split(/\s+/).includes("canonical")) || {}).href || ""
  if (!Canonical) Add("canonical", "fail", "missing")
  else if (!IsAbsolute(Canonical)) Add("canonical", "warn", `relative: ${Canonical}`)
  else if (FinalUrl && !SameUrl(Canonical, FinalUrl)) Add("canonical", "warn", `points elsewhere: ${Canonical}`)
  else Add("canonical", "pass", Canonical)

  const OgTitle = MetaContent(Metas, "og:title")
  const OgImage = MetaContent(Metas, "og:image")
  Add("og:title", OgTitle ? "pass" : "warn", OgTitle || "missing")
  Add("og:image", !OgImage ? "warn" : IsAbsolute(OgImage) ? "pass" : "warn", OgImage ? (IsAbsolute(OgImage) ? OgImage : `relative: ${OgImage}`) : "missing")

  const Blocks = [...Html.matchAll(/<script\b[^>]*type\s*=\s*["']application\/ld\+json["'][^>]*>([\s\S]*?)<\/script>/gi)].map((M) => M[1])
  if (!Blocks.length) Add("JSON-LD", "warn", "none")
  else {
    const Types = []
    let Broken = 0
    for (const Block of Blocks) {
      try {
        const Data = JSON.parse(Block)
        const Items = Array.isArray(Data) ? Data : Data["@graph"] ? Data["@graph"] : [Data]
        for (const Item of Items) Types.push([].concat(Item["@type"] || "?").join("/"))
      } catch {
        Broken += 1
      }
    }
    Add("JSON-LD", Broken ? "fail" : "pass", `${Types.join(", ") || "no @type"}${Broken ? ` · ${Broken} invalid block(s)` : ""}`)
  }

  const Alternates = Tags(Html, "link").filter((L) => (L.rel || "").toLowerCase() === "alternate" && L.hreflang)
  if (Alternates.length) {
    const Langs = Alternates.map((L) => L.hreflang.toLowerCase())
    Add("hreflang", Langs.includes("x-default") ? "pass" : "warn", `${Langs.join(", ")}${Langs.includes("x-default") ? "" : " · no x-default"}`)
  }

  const Text = ServerText(Html)
  Add("Content in server HTML", Text.length >= MinServerText ? "pass" : "fail", `${Text.length} chars of text without JavaScript`)

  const Images = Tags(Html, "img")
  const NoAlt = Images.filter((I) => !("alt" in I)).length
  if (Images.length) Add("img alt", NoAlt ? "warn" : "pass", `${NoAlt} of ${Images.length} without alt`)

  return Results
}

function CheckRobotsTxt(Text) {
  const Lines = Text.split(/\r?\n/).map((L) => L.replace(/#.*/, "").trim()).filter(Boolean)
  let Star = false
  let BlocksAll = false
  const Sitemaps = []
  for (const Line of Lines) {
    const [Key, ...Rest] = Line.split(":")
    const Value = Rest.join(":").trim()
    const Name = Key.trim().toLowerCase()
    if (Name === "user-agent") Star = Value === "*"
    else if (Name === "disallow" && Star && Value === "/") BlocksAll = true
    else if (Name === "sitemap") Sitemaps.push(Value)
  }
  return { BlocksAll, Sitemaps }
}

async function CheckSite(Origin) {
  const Results = []
  const Add = (Check, Level, Value) => Results.push({ Check, Level, Value })
  let SitemapUrl = `${Origin}/sitemap.xml`
  let SitemapBody = ""
  try {
    const Robots = await Get(`${Origin}/robots.txt`)
    if (Robots.Status !== 200) Add("robots.txt", "warn", `HTTP ${Robots.Status}`)
    else if (/<html\b/i.test(Robots.Body)) Add("robots.txt", "fail", "returns an HTML page (SPA fallback), not a robots file")
    else {
      const Parsed = CheckRobotsTxt(Robots.Body)
      Add("robots.txt", Parsed.BlocksAll ? "fail" : "pass", Parsed.BlocksAll ? "Disallow: / for every crawler" : `${Parsed.Sitemaps.length} sitemap line(s)`)
      if (Parsed.Sitemaps[0]) SitemapUrl = Parsed.Sitemaps[0]
    }
  } catch (Err) {
    Add("robots.txt", "warn", `unreachable: ${Err.message}`)
  }
  try {
    const Sitemap = await Get(SitemapUrl)
    const IsXml = /<(urlset|sitemapindex)\b/i.test(Sitemap.Body)
    Add("sitemap", Sitemap.Status === 200 && IsXml ? "pass" : "fail", `${SitemapUrl} · HTTP ${Sitemap.Status}${IsXml ? "" : " · not a sitemap"}`)
    if (Sitemap.Status === 200 && IsXml) SitemapBody = Sitemap.Body
  } catch (Err) {
    Add("sitemap", "fail", `unreachable: ${Err.message}`)
  }
  return { Results, SitemapBody }
}

function Table(Rows) {
  const Icon = { pass: "✅", warn: "⚠️", fail: "❌" }
  const Clean = (S) => String(S).replace(/\|/g, "\\|").slice(0, 140)
  return ["| Check | Result | Value |", "|---|---|---|", ...Rows.map((R) => `| ${R.Check} | ${Icon[R.Level]} | ${Clean(R.Value)} |`)].join("\n")
}

async function Main(Args) {
  const Json = Args.includes("--json")
  const Urls = Args.filter((A) => !A.startsWith("--"))
  if (!Urls.length) {
    console.error("usage: node seo-check.mjs <url> [<url> ...] [--json]")
    return 2
  }
  const Report = []
  const Sites = new Map()
  for (const Url of Urls) {
    let Rows
    try {
      const Page = await Get(Url)
      const Html = Page.Body
      Rows = CheckHtml(Page.Body, { Status: Page.Status, FinalUrl: Page.FinalUrl, RobotsHeader: Page.Headers.get("x-robots-tag") || "" })
      if (Page.Redirected) Rows.unshift({ Check: "Redirect", Level: "warn", Value: `${Url} → ${Page.FinalUrl}` })
      const Origin = new URL(Page.FinalUrl || Url).origin
      if (!Sites.has(Origin)) Sites.set(Origin, await CheckSite(Origin))
      const Site = Sites.get(Origin)
      if (Site.SitemapBody && !/<sitemapindex\b/i.test(Site.SitemapBody)) {
        const Canonical = (Tags(Html, "link").find((L) => (L.rel || "").toLowerCase().split(/\s+/).includes("canonical")) || {}).href || ""
        const Locs = [...Site.SitemapBody.matchAll(/<loc>\s*([^<]+?)\s*<\/loc>/gi)].map((M) => DecodeEntities(M[1]))
        const Listed = Locs.some((L) => SameUrl(L, Page.FinalUrl || Url))
        const CanonicalListed = !Listed && Canonical && Locs.some((L) => SameUrl(L, Canonical))
        Rows.push({ Check: "Listed in sitemap", Level: Listed || CanonicalListed ? "pass" : "warn", Value: Listed ? "yes" : CanonicalListed ? "its canonical is listed" : "not found" })
      }
    } catch (Err) {
      Rows = [{ Check: "Fetch", Level: "fail", Value: [Err.message, Err.cause?.code, Err.cause?.message].filter(Boolean).join(" · ") }]
    }
    Report.push({ Url, Rows })
  }
  const Failed = Report.some((R) => R.Rows.some((Row) => Row.Level === "fail")) || [...Sites.values()].some((S) => S.Results.some((Row) => Row.Level === "fail"))
  if (Json) console.log(JSON.stringify({ Pages: Report, Sites: Object.fromEntries([...Sites].map(([K, V]) => [K, V.Results])), Failed }, null, 2))
  else {
    for (const [Origin, Site] of Sites) console.log(`## Site ${Origin}\n\n${Table(Site.Results)}\n`)
    for (const Page of Report) console.log(`## ${Page.Url}\n\n${Table(Page.Rows)}\n`)
    console.log(Failed ? "Result: FAIL" : "Result: PASS")
    console.log("Not measured here: Core Web Vitals (use PageSpeed Insights) and rich-result eligibility (use the Rich Results Test).")
  }
  return Failed ? 1 : 0
}

Main(process.argv.slice(2)).then((Code) => process.exit(Code), (Err) => {
  console.error(Err.message)
  process.exit(2)
})
