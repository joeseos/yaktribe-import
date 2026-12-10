// XenForo BB code to the HTML Munda Manager's forum editor writes.
//
// The output only uses tags the app's sanitizer keeps (sanitizeArticleHtml),
// and the app sanitizes again on every read, so anything odd here is dropped
// there rather than shown. Quotes come out in the app's own quote shape so
// "Quote" on a reply still strips them.

type TextNode = { type: 'text'; text: string };
type ItemNode = { type: 'item' };
type TagNode = { type: 'tag'; name: string; option: string | null; attrs: Record<string, string>; children: Node[] };
type Node = TextNode | ItemNode | TagNode;

/** Looks up what the message points at in the new forum. Filled per batch from the import's maps. */
export interface Resolver {
  /** Path of the page a post is on, with #post-N, or null if the post wasn't imported. */
  postHref(xfPostId: number): string | null;
  threadHref(xfThreadId: number): string | null;
  /** The Munda Manager profile of an imported author, for a mention link. */
  mention(xfUserId: number): { profileId: string } | null;
  /** An image attached to an imported post, or null if it isn't one. `src` is null until the bucket's URL is set. */
  attachment(attachmentId: number): Image | null;
  /** A public gallery image, or null if the item is private, members-only, not an image or gone. */
  galleryMedia(mediaId: number): Image | null;
  /** The public gallery images in an album, none if the album is private, members-only or gone. */
  galleryAlbum(albumId: number): Image[];
}

export interface Image {
  src: string | null;
}

export interface ConvertStats {
  unknownTags: Record<string, number>;
  /** Tags converted with something lost, e.g. [COLOR] keeps its text but not the colour. */
  lossyTags: Record<string, number>;
  attachmentsDropped: number;
  /** [GALLERY] embeds of items that aren't public images, and of albums with none */
  galleryDropped: number;
  /** Attachment and gallery images that point at the image bucket */
  imagesLinked: number;
  httpImagesLinked: number;
}

export function emptyStats(): ConvertStats {
  return { unknownTags: {}, lossyTags: {}, attachmentsDropped: 0, galleryDropped: 0, imagesLinked: 0, httpImagesLinked: 0 };
}

const KNOWN = new Set([
  'b', 'i', 'u', 's', 'color', 'font', 'size', 'url', 'email', 'img', 'quote', 'code', 'php', 'html',
  'icode', 'plain', 'list', 'left', 'center', 'right', 'justify', 'indent', 'heading', 'spoiler',
  'ispoiler', 'media', 'attach', 'gallery', 'user', 'hr', 'table', 'tr', 'td', 'th', 'sub', 'sup',
]);
// Their content is taken as it is, not parsed for more tags
const RAW = new Set(['code', 'php', 'html', 'icode', 'plain', 'img', 'media', 'attach', 'gallery']);
const VOID = new Set(['hr']);
const BLOCK = new Set([
  'quote', 'code', 'php', 'html', 'list', 'heading', 'spoiler', 'left', 'center', 'right', 'justify',
  'indent', 'table', 'hr',
]);
const LOSSY = new Set(['color', 'font', 'size', 'left', 'center', 'right', 'justify', 'indent', 'sub', 'sup', 'ispoiler']);

const TAG = /\[(\/?)([a-z]+|\*)(=[^\]]*|\s[^\]]*)?\]/gi;
// A thread link can point at one of its posts: …/threads/title.12/post-345, …/#post-345 or …/page-3#post-345
const YAKTRIBE_LINK =
  /^https?:\/\/(?:www\.)?yaktribe\.games\/community\/(threads|posts)\/(?:[^/?#]*\.)?(\d+)\/?(?:(?:page-\d+)?[/#]?post-(\d+))?/i;

// [IMG] addresses of YakTribe's own files: …/media/title.123/full (a gallery item) and …/attachments/photo-jpg.456/
const YAKTRIBE_IMAGE =
  /^https?:\/\/(?:www\.)?yaktribe\.games\/community\/(media|attachments)\/(?:[^/?#]*\.)?(\d+)\/?(?:full\/?)?(?:[?#].*)?$/i;

/** The gallery item or attachment an [IMG] shows from YakTribe, which the import stores like an embed */
function yaktribeImage(src: string): { media: boolean; id: number } | null {
  const image = YAKTRIBE_IMAGE.exec(src.trim());
  return image ? { media: image[1].toLowerCase() === 'media', id: Number(image[2]) } : null;
}

/** The YakTribe thread or post a link goes to */
function yaktribeTarget(url: string): { post: boolean; id: number } | null {
  const link = YAKTRIBE_LINK.exec(url);
  if (!link) return null;
  return link[3] ? { post: true, id: Number(link[3]) } : { post: link[1].toLowerCase() === 'posts', id: Number(link[2]) };
}
// Where the imported threads live, for links that show their own address
const SITE = 'https://www.mundamanager.com';
// A URL typed as plain text, without the punctuation that usually follows one
const BARE_URL = /https?:\/\/[^\s<>"[\]]*[^\s<>"[\].,;:!?)']/gi;

// YakTribe's smilies (xf_smilie, 2026-11-27), which XenForo keeps as text and draws as images.
// Munda Manager shows text as typed, so they become emoji.
const SMILIES: Record<string, string[]> = {
  '🦶': [':barefoot:'],
  '😟': [':cautious:'],
  '🤬': [':censored:'],
  '☕': [':coffee:'],
  '😢': [':cry:'],
  '🤭': [':giggle:'],
  '😂': [':LOL:'],
  '😍': [':love:'],
  '🙇': [':notworthy:'],
  '🤣': [':ROFLMAO:'],
  '🤢': [':sick:'],
  '😴': [':sleep:'],
  '🙂': [':)', ':-)', '(:'],
  '😏': [':sneaky:'],
  '👎': ['(n)'],
  '👍': ['(y)'],
  '🤔': [':unsure:'],
  '😗': [':whistle:'],
  '😆': [':X3:'],
  '😉': [';)'],
  '🙁': [':('],
  '😠': [':mad:', '>:(', ':@'],
  '😕': [':confused:'],
  '😎': [':cool:', '8-)'],
  '😛': [':p', ':P', ':-p', ':-P'],
  '😀': [':D'],
  '😮': [':eek:', ':o'],
  '😳': [':oops:'],
  '🙄': [':rolleyes:'],
  '🤨': ['o_O', 'O_o', 'o.O', 'O.o'],
};
const EMOJI = new Map(Object.entries(SMILIES).flatMap(([emoji, texts]) => texts.map((text) => [text, emoji])));
// Longest first, so >:( wins over :(. Case matters. A smilie may follow a word
// ("great:)", in 1,572 YakTribe posts), but a letter or digit at its own edge
// must not touch another, so ":Do" and "hello.Our" stay text.
const isWordChar = (char: string) => /[\p{L}\p{N}]/u.test(char);
const SMILIE = new RegExp(
  `(${[...EMOJI.keys()]
    .sort((a, b) => b.length - a.length)
    .map((text) => {
      const escaped = text.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
      return `${isWordChar(text[0]) ? '(?<![\\p{L}\\p{N}])' : ''}${escaped}${isWordChar(text.at(-1)!) ? '(?![\\p{L}\\p{N}])' : ''}`;
    })
    .join('|')})`,
  'gu',
);

function bump(counts: Record<string, number>, key: string) {
  // hasOwn: a tag named like an Object method, such as [constructor], must count from 0 too
  counts[key] = (Object.hasOwn(counts, key) ? counts[key] : 0) + 1;
}

/** An attachment or gallery image, or a placeholder while the bucket's URL isn't set. */
export function imageHtml(image: Image, alt = ''): string {
  return image.src ? `<img src="${escapeHtml(image.src)}" alt="${escapeHtml(alt)}">` : '<em>[image]</em>';
}

/** The gallery item or album a [GALLERY=media, 123] or [GALLERY=album, 45] embed shows; other options give null. */
function galleryEmbed(node: TagNode): { album: boolean; id: number } | null {
  const embed = /^\s*(media|album)\s*,\s*(\d+)\s*$/i.exec(node.option ?? '');
  return embed ? { album: embed[1].toLowerCase() === 'album', id: Number(embed[2]) } : null;
}

export function escapeHtml(text: string): string {
  return text.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;');
}

function unquote(value: string): string {
  return value.trim().replace(/^(["'])([\s\S]*)\1$/, '$2');
}

function parseOption(raw: string | undefined): { option: string | null; attrs: Record<string, string> } {
  if (!raw) return { option: null, attrs: {} };
  if (raw.startsWith('=')) return { option: unquote(raw.slice(1)), attrs: {} };
  const attrs: Record<string, string> = {};
  for (const [, key, value] of raw.matchAll(/([a-z]+)=("[^"]*"|'[^']*'|\S+)/gi)) attrs[key.toLowerCase()] = unquote(value);
  return { option: null, attrs };
}

export function parse(message: string, stats: ConvertStats): Node[] {
  const text = message.replace(/\r\n?/g, '\n');
  const root: TagNode = { type: 'tag', name: '', option: null, attrs: {}, children: [] };
  const stack: TagNode[] = [root];
  const top = () => stack[stack.length - 1];
  const pushText = (value: string) => {
    if (!value) return;
    const siblings = top().children;
    const last = siblings[siblings.length - 1];
    if (last?.type === 'text') last.text += value;
    else siblings.push({ type: 'text', text: value });
  };

  let index = 0;
  TAG.lastIndex = 0;
  for (let match = TAG.exec(text); match; match = TAG.exec(text)) {
    const [whole, slash, rawName, rawOption] = match;
    const name = rawName.toLowerCase();
    pushText(text.slice(index, match.index));
    index = match.index + whole.length;

    if (name === '*') {
      if (slash) continue;
      top().children.push({ type: 'item' });
      continue;
    }
    if (!KNOWN.has(name)) {
      if (!slash) bump(stats.unknownTags, name);
      pushText(whole);
      continue;
    }
    if (slash) {
      const open = stack.findLastIndex((node, i) => i > 0 && node.name === name);
      if (open === -1) {
        if (!VOID.has(name)) pushText(whole);
        continue;
      }
      stack.length = open;
      continue;
    }

    const node: TagNode = { type: 'tag', name, ...parseOption(rawOption), children: [] };
    if (RAW.has(name)) {
      // An unclosed raw tag stays as text, as on XenForo, rather than swallowing the rest of the post
      const close = new RegExp(`\\[/${name}\\]`, 'ig');
      close.lastIndex = index;
      const end = close.exec(text);
      if (!end) {
        pushText(whole);
        continue;
      }
      if (end.index > index) node.children.push({ type: 'text', text: text.slice(index, end.index) });
      top().children.push(node);
      index = close.lastIndex;
      TAG.lastIndex = index;
      continue;
    }
    top().children.push(node);
    if (VOID.has(name)) continue;
    stack.push(node);
  }
  pushText(text.slice(index));
  return root.children;
}

function rawText(node: TagNode): string {
  return node.children.map((child) => (child.type === 'text' ? child.text : '')).join('');
}

export function emptyRefs() {
  return {
    postIds: new Set<number>(), threadIds: new Set<number>(),
    attachmentIds: new Set<number>(), mediaIds: new Set<number>(), albumIds: new Set<number>(),
  };
}

/** The ids a message refers to, so the import can look them all up for a batch at once. */
export function collectRefs(nodes: Node[], refs = emptyRefs()) {
  const addLink = (href: string) => {
    const target = yaktribeTarget(href);
    if (target) (target.post ? refs.postIds : refs.threadIds).add(target.id);
  };
  for (const node of nodes) {
    if (node.type === 'text') {
      for (const [href] of node.text.matchAll(BARE_URL)) addLink(href);
      continue;
    }
    if (node.type !== 'tag') continue;
    if (node.name === 'quote') {
      const post = node.option && /post:\s*(\d+)/i.exec(node.option);
      if (post) refs.postIds.add(Number(post[1]));
    }
    if (node.name === 'url') addLink(node.option ?? rawText(node));
    if (node.name === 'attach' && /^\s*\d+\s*$/.test(rawText(node))) refs.attachmentIds.add(Number(rawText(node)));
    if (node.name === 'gallery') {
      const embed = galleryEmbed(node);
      if (embed) (embed.album ? refs.albumIds : refs.mediaIds).add(embed.id);
    }
    if (node.name === 'img') {
      const image = yaktribeImage(rawText(node));
      if (image) (image.media ? refs.mediaIds : refs.attachmentIds).add(image.id);
    }
    collectRefs(node.children, refs);
  }
  return refs;
}

class Renderer {
  private readonly resolver: Resolver;
  private readonly stats: ConvertStats;
  /** Inside a link's label, where plain URLs must not become links of their own */
  private insideLink = 0;

  constructor(resolver: Resolver, stats: ConvertStats) {
    this.resolver = resolver;
    this.stats = stats;
  }

  private href(url: string): string | null {
    const trimmed = url.trim();
    const target = yaktribeTarget(trimmed);
    if (target) {
      const moved = target.post ? this.resolver.postHref(target.id) : this.resolver.threadHref(target.id);
      if (moved) return moved;
    }
    if (/^\/community\//.test(trimmed)) return `https://yaktribe.games${trimmed}`;
    if (/^www\./i.test(trimmed)) return `https://${trimmed}`;
    // Munda Manager keeps only https links; nearly every site that answered http in 2013 answers https now
    if (/^http:\/\//i.test(trimmed)) return `https://${trimmed.slice(7)}`;
    return /^(https:\/\/|mailto:)/i.test(trimmed) ? trimmed : null;
  }

  /** Without a label the link shows its address: the new one when it goes to an imported thread or post. */
  private link(url: string, label?: string): string {
    const href = this.href(url);
    const text = label ?? escapeHtml(href?.startsWith('/') ? `${SITE}${href}` : url);
    return href ? `<a href="${escapeHtml(href)}">${text}</a>` : text;
  }

  /** [PLAIN] passes smilies: false, as XenForo shows its smilies as typed. */
  private text(text: string, autolink = this.insideLink === 0, smilies = true): string {
    // split() puts the smilies it matched at the odd indexes
    const plain = (part: string) =>
      (smilies ? part.split(SMILIE) : [part])
        .map((piece, index) => (index % 2 ? EMOJI.get(piece) : escapeHtml(piece)))
        .join('')
        .replace(/\n/g, '<br>');
    if (!autolink) return plain(text);
    let html = '';
    let last = 0;
    for (const { 0: url, index } of text.matchAll(BARE_URL)) {
      html += plain(text.slice(last, index)) + this.link(url);
      last = index + url.length;
    }
    return html + plain(text.slice(last));
  }

  private image(image: Image, alt?: string): string {
    this.stats.imagesLinked++;
    return imageHtml(image, alt);
  }

  private label(node: TagNode): string {
    this.insideLink++;
    try {
      return this.inlineChildren(node.children);
    } finally {
      this.insideLink--;
    }
  }

  private inlineChildren(nodes: Node[]): string {
    return nodes.map((node) => this.inline(node)).join('');
  }

  private inline(node: Node): string {
    if (node.type === 'text') return this.text(node.text);
    if (node.type === 'item') return '';
    if (LOSSY.has(node.name)) bump(this.stats.lossyTags, node.name);
    const inner = () => this.inlineChildren(node.children);
    switch (node.name) {
      case 'b': return `<strong>${inner()}</strong>`;
      case 'i': return `<em>${inner()}</em>`;
      case 'u': return `<u>${inner()}</u>`;
      case 's': return `<s>${inner()}</s>`;
      case 'icode':
      case 'code':
      case 'php':
      case 'html': return `<code>${escapeHtml(rawText(node))}</code>`;
      case 'plain': return this.text(rawText(node), false, false);
      case 'url': return this.link(node.option ?? rawText(node), node.option ? this.label(node) : undefined);
      case 'email': {
        const address = node.option ?? rawText(node);
        return `<a href="mailto:${escapeHtml(address)}">${node.option ? this.label(node) : escapeHtml(address)}</a>`;
      }
      case 'img': {
        const src = rawText(node).trim();
        const own = yaktribeImage(src);
        const stored = own && (own.media ? this.resolver.galleryMedia(own.id) : this.resolver.attachment(own.id));
        if (stored) return this.image(stored, node.attrs.alt);
        if (/^https:\/\//i.test(src)) return `<img src="${escapeHtml(src)}" alt="${escapeHtml(node.attrs.alt ?? '')}">`;
        this.stats.httpImagesLinked++;
        return this.link(src);
      }
      case 'media': {
        const id = rawText(node).trim();
        const site = (node.option ?? '').toLowerCase();
        const url = site === 'youtube' ? `https://www.youtube.com/watch?v=${id}` : site === 'vimeo' ? `https://vimeo.com/${id}` : null;
        if (!url) bump(this.stats.lossyTags, `media=${site}`);
        return url ? this.link(url) : escapeHtml(id);
      }
      case 'attach': {
        const image = /^\s*\d+\s*$/.test(rawText(node)) ? this.resolver.attachment(Number(rawText(node))) : null;
        if (image) return this.image(image, node.attrs.alt);
        this.stats.attachmentsDropped++;
        return '<em>[attachment not migrated]</em>';
      }
      case 'gallery': {
        const embed = galleryEmbed(node);
        // Munda Manager has no albums, so an album shows all its images
        const images = !embed ? [] : embed.album ? this.resolver.galleryAlbum(embed.id)
          : [this.resolver.galleryMedia(embed.id)].filter((image) => image !== null);
        if (images.length) return images.map((image) => this.image(image)).join(' ');
        this.stats.galleryDropped++;
        return '<em>[gallery item not migrated]</em>';
      }
      case 'user': {
        const profile = node.option && /^\d+$/.test(node.option) ? this.resolver.mention(Number(node.option)) : null;
        const label = rawText(node).replace(/^@/, '');
        return profile
          ? `<a data-type="mention" data-id="${profile.profileId}" data-label="${escapeHtml(label)}">@${escapeHtml(label)}</a>`
          : `<strong>@${escapeHtml(label)}</strong>`;
      }
      case 'hr': return '';
      default: return inner();
    }
  }

  /** Children of a block container: text split into paragraphs, block tags as their own blocks. */
  blocks(nodes: Node[]): string {
    const out: string[] = [];
    let paragraph = '';
    const flush = () => {
      const html = paragraph.replace(/^(\s|<br>)+|(\s|<br>)+$/g, '');
      if (html) out.push(`<p>${html}</p>`);
      paragraph = '';
    };
    for (const node of nodes) {
      if (node.type === 'text') {
        node.text.split(/\n[ \t]*\n+/).forEach((part, i) => {
          if (i > 0) flush();
          paragraph += this.text(part);
        });
      } else if (node.type === 'tag' && BLOCK.has(node.name)) {
        flush();
        out.push(this.block(node));
      } else {
        paragraph += this.inline(node);
      }
    }
    flush();
    return out.join('');
  }

  private block(node: TagNode): string {
    if (LOSSY.has(node.name)) bump(this.stats.lossyTags, node.name);
    switch (node.name) {
      case 'quote': return this.quote(node);
      case 'code':
      case 'php':
      case 'html': return `<pre><code>${escapeHtml(rawText(node).replace(/^\n+|\n+$/g, ''))}</code></pre>`;
      case 'list': {
        const items: Node[][] = [];
        for (const child of node.children) {
          if (child.type === 'item') items.push([]);
          else if (items.length) items[items.length - 1].push(child);
        }
        const tag = node.option ? 'ol' : 'ul';
        return `<${tag}>${items.map((item) => `<li>${this.blocks(item) || '<p></p>'}</li>`).join('')}</${tag}>`;
      }
      case 'heading': {
        const level = Math.min(Math.max(Number(node.option) || 1, 1), 3) + 1;
        return `<h${level}>${this.inlineChildren(node.children)}</h${level}>`;
      }
      case 'spoiler': {
        const title = node.option ? `: ${escapeHtml(node.option)}` : '';
        return `<blockquote><p><strong>Spoiler${title}</strong></p>${this.blocks(node.children)}</blockquote>`;
      }
      case 'hr': return '<hr>';
      case 'table': {
        // As the editor writes a table: rows straight in tbody, each cell's content in paragraphs
        const rows = node.children
          .filter((row): row is TagNode => row.type === 'tag' && row.name === 'tr')
          .map((row) => row.children
            .filter((cell): cell is TagNode => cell.type === 'tag' && (cell.name === 'td' || cell.name === 'th'))
            .map((cell) => `<${cell.name}>${this.blocks(cell.children) || '<p></p>'}</${cell.name}>`)
            .join(''))
          .filter(Boolean);
        return rows.length ? `<table><tbody>${rows.map((row) => `<tr>${row}</tr>`).join('')}</tbody></table>` : '';
      }
      default: return this.blocks(node.children);
    }
  }

  private quote(node: TagNode): string {
    const body = this.blocks(node.children);
    if (!node.option) return `<blockquote>${body}</blockquote>`;
    const [, name = '', post] = /^\s*(.*?)\s*(?:,\s*post:\s*(\d+))?(?:,\s*member:\s*\d+)?\s*$/i.exec(node.option) ?? [];
    if (!name) return `<blockquote>${body}</blockquote>`;
    const href = post ? this.resolver.postHref(Number(post)) : null;
    const author = href ? `<a href="${escapeHtml(href)}">${escapeHtml(name)}</a>` : escapeHtml(name);
    return `<blockquote><p>Originally posted by <strong>${author}</strong></p>${body}</blockquote>`;
  }
}

export function render(nodes: Node[], resolver: Resolver, stats: ConvertStats): string {
  return new Renderer(resolver, stats).blocks(nodes) || '<p></p>';
}

export function bbcodeToHtml(message: string, resolver: Resolver, stats = emptyStats()): string {
  return render(parse(message, stats), resolver, stats);
}
