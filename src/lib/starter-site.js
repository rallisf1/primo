export function createStarterSite({ name, url }, createId) {
  const id = createId()
  const page = createId()
  const blocks = [
    {
      name: 'Nav',
      values: { brand: name, link_label: 'Latest post' },
      html: `<header class="starter-nav" id="top">
  <a class="brand" href="#top">{brand}</a>
  <a class="desktop-link" href="#post">{link_label}</a>
  <details class="mobile-menu">
    <summary>Menu</summary>
    <a href="#post">{link_label}</a>
  </details>
</header>`,
      css: `.starter-nav { display: flex; align-items: center; justify-content: space-between; gap: 1rem; padding: 1.25rem 0; border-bottom: 1px solid var(--line); }
.brand { font-weight: 750; text-decoration: none; }
.mobile-menu { display: none; }
@media (max-width: 38rem) {
  .desktop-link { display: none; }
  .mobile-menu { display: block; position: relative; }
  summary { cursor: pointer; }
  .mobile-menu a { position: absolute; z-index: 1; right: 0; top: 100%; padding: 0.75rem; background: var(--paper); border: 1px solid var(--line); white-space: nowrap; }
}`,
    },
    {
      name: 'Hero',
      values: {
        eyebrow: 'An independent journal',
        headline: 'Make room for good ideas.',
        introduction: 'A place to share what you’re making, learning, and thinking about.',
        link_label: 'Read the latest post',
      },
      html: `<section class="starter-hero">
  <p class="eyebrow">{eyebrow}</p>
  <h1>{headline}</h1>
  <p class="intro">{introduction}</p>
  <a class="hero-link" href="#post">{link_label} <span aria-hidden="true">→</span></a>
</section>`,
      css: `.starter-hero { padding: clamp(4rem, 11vw, 8rem) 0; border-bottom: 1px solid var(--line); }
.eyebrow { color: var(--accent); font-size: 0.78rem; font-weight: 700; letter-spacing: 0.12em; text-transform: uppercase; }
h1 { margin: 0.6rem 0 1rem; max-width: 12ch; font: 400 clamp(3rem, 10vw, 6.5rem)/0.96 Georgia, serif; letter-spacing: -0.05em; }
.intro { max-width: 42ch; font-size: 1.15rem; }
.hero-link { display: inline-flex; gap: 0.65rem; margin-top: 1rem; padding: 0.75rem 1rem; border-radius: 0.25rem; background: var(--ink); color: var(--paper); text-decoration: none; }`,
    },
    {
      name: 'Single Post',
      values: {
        category: 'Notes',
        headline: 'Start here',
        body: {
          markdown: 'Every site starts somewhere. Use this space to introduce yourself, share a project, or tell readers what comes next.',
          html: '<p>Every site starts somewhere. Use this space to introduce yourself, share a project, or tell readers what comes next.</p>',
        },
      },
      html: `<article id="post">
  <p class="eyebrow">{category}</p>
  <h2>{headline}</h2>
  <div class="post-content">{@html body.html}</div>
</article>`,
      css: `article { max-width: 46rem; padding: clamp(3rem, 8vw, 6rem) 0; }
.eyebrow { color: var(--accent); font-size: 0.8rem; font-weight: 700; letter-spacing: 0.1em; text-transform: uppercase; }
h2 { margin: 0.5rem 0 1rem; font: 400 clamp(2rem, 6vw, 3.5rem)/1.08 Georgia, serif; }
.post-content { font-size: 1.1rem; }`,
    },
    {
      name: 'Footer',
      values: { brand: name, link_label: 'Back to top' },
      html: `<footer class="starter-footer"><span>{brand}</span><a href="#top">{link_label} ↑</a></footer>`,
      css: `.starter-footer { display: flex; flex-wrap: wrap; justify-content: space-between; gap: 1rem; padding: 1.5rem 0 2.5rem; border-top: 1px solid var(--line); font-size: 0.9rem; }`,
    },
  ]
  const symbols = blocks.map(({ name, values, html, css }, index) => ({
    id: createId(), site: id, index, name, code: { html, css, js: '' },
    fields: Object.entries(values).map(([key, value]) => ({
      id: createId(), key, label: key[0].toUpperCase() + key.slice(1).replaceAll('_', ' '),
      type: typeof value === 'string' ? 'text' : 'markdown', fields: [], options: {}, is_static: false,
    })),
    content: { en: values },
  }))

  return {
    site: {
      id, name, url, fields: [], content: { en: {} },
      code: {
        html: { head: '<meta name="viewport" content="width=device-width, initial-scale=1">', below: '' },
        css: `#page { --paper: #fcfaf4; --ink: #24211d; --accent: #8a4227; --line: #dfd6c6; margin: 0 auto; padding: 0 1.25rem; max-width: 68rem; background: var(--paper); color: var(--ink); font: 1rem/1.6 system-ui, sans-serif; }
#page a { color: inherit; }
#page .hero-link { color: var(--paper); }`,
        js: '',
      },
    },
    pages: [{
      id: page, site: id, url: 'index', name: 'Home', parent: null, fields: [], content: { en: {} },
      code: { html: { head: '', below: '' }, css: '', js: '' },
    }],
    symbols,
    sections: symbols.map(({ id: symbol, index, content }) => ({
      id: createId(), page, symbol, index, content: structuredClone(content),
    })),
  }
}
