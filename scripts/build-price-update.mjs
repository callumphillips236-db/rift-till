// Builds the daily price file the till loads from GitHub, so prices update on any device without the laptop.
// Same shape as the file "Update Rift Till.bat" makes, trimmed to the fields the till reads.
// Run: node scripts/build-price-update.mjs <output folder>   (Node 20+, no packages needed)
import { mkdir, writeFile } from 'node:fs/promises';
import { createHash } from 'node:crypto';
import { join } from 'node:path';

const OUT = process.argv[2] || 'out';
const TCG = 'https://tcgcsv.com/tcgplayer/89'; // TCGplayer catalogue mirror, Riftbound category
const CM_GAME = 22; // Riftbound on Cardmarket
const CM = {
  guide: `https://downloads.s3.cardmarket.com/productCatalog/priceGuide/price_guide_${CM_GAME}.json`,
  products: `https://downloads.s3.cardmarket.com/productCatalog/productList/products_singles_${CM_GAME}.json`,
};
const ECB = 'https://www.ecb.europa.eu/stats/eurofxref/eurofxref-daily.xml';
const CM_FIELDS = ['trend', 'avg30', 'avg7', 'avg1', 'low', 'avg'];
const KEEP_EXT = new Set(['Number', 'Domain', 'Card Type', 'Rarity', 'Energy Cost', 'Might']);
const UA = { 'User-Agent': 'rift-till-daily-prices (GitHub Actions)' };

const sleep = ms => new Promise(r => setTimeout(r, ms));
async function get(url, as = 'json') {
  let last;
  for (let i = 0; i < 4; i++) {
    try {
      const r = await fetch(url, { headers: UA });
      if (!r.ok) throw new Error(`HTTP ${r.status} for ${url}`);
      return as === 'json' ? await r.json() : await r.text();
    } catch (e) { last = e; await sleep(2000 * (i + 1)); }
  }
  throw last;
}

async function cardList() {
  const groups = (await get(`${TCG}/groups`)).results || [];
  const pages = [];
  for (const g of groups) {
    const prods = (await get(`${TCG}/${g.groupId}/products`)).results || [];
    pages.push({ results: prods.map(p => ({
      productId: p.productId, groupId: p.groupId, name: p.name, imageUrl: p.imageUrl,
      extendedData: (p.extendedData || []).filter(e => KEEP_EXT.has(e.name)).map(e => ({ name: e.name, value: e.value })),
    })) });
    await sleep(250);
  }
  const g2 = groups.map(g => ({ groupId: g.groupId, name: g.name, abbreviation: g.abbreviation, publishedOn: g.publishedOn }));
  // The till re-imports the card list only when this stamp changes, so it is a fingerprint of the content, not a date.
  const createdAt = 'tcg-' + createHash('sha1').update(JSON.stringify([g2, pages])).digest('hex').slice(0, 16);
  return { riftTillTcg: 1, createdAt, groups: g2, pages };
}

async function main() {
  const out = { riftTillUpdate: 1, builtAt: new Date().toISOString() };
  const problems = [];

  const guide = await get(CM.guide); // without the price guide there's nothing worth publishing
  out.guide = { createdAt: guide.createdAt, priceGuides: (guide.priceGuides || []).map(g => {
    const x = { idProduct: g.idProduct };
    for (const f of CM_FIELDS) { if (g[f] != null) x[f] = g[f]; if (g[f + '-foil'] != null) x[f + '-foil'] = g[f + '-foil']; }
    return x;
  }) };
  if (!out.guide.priceGuides.length) throw new Error('The Cardmarket price guide was empty');

  try {
    const p = await get(CM.products);
    out.products = { createdAt: p.createdAt, products: (p.products || []).map(x => ({ idProduct: x.idProduct, name: x.name, idExpansion: x.idExpansion })) };
  } catch (e) { problems.push('Cardmarket product list: ' + e.message); }

  try {
    const xml = await get(ECB, 'text');
    const rate = xml.match(/currency=['"]GBP['"]\s+rate=['"]([\d.]+)['"]/), day = xml.match(/time=['"](\d{4}-\d{2}-\d{2})['"]/);
    if (rate) out.fx = { gbp: +rate[1], date: day ? day[1] : '', source: 'ECB' };
  } catch (e) { problems.push('euro rate: ' + e.message); }

  try { out.cards = await cardList(); } catch (e) { problems.push('card list: ' + e.message); }

  await mkdir(OUT, { recursive: true });
  await writeFile(join(OUT, 'rift-till-update.json'), JSON.stringify(out));
  // A tiny file the till checks first, so it only downloads the big one when something changed.
  const stamp = { builtAt: out.builtAt, guide: out.guide.createdAt, products: out.products?.createdAt || '', cards: out.cards?.createdAt || '', fx: out.fx?.date || '' };
  await writeFile(join(OUT, 'rift-till-update-stamp.json'), JSON.stringify(stamp));
  await writeFile(join(OUT, 'README.md'), `Daily Rift Till price file, rebuilt by the "Daily prices" workflow. Built ${out.builtAt}.\n`);
  console.log(`Built: guide ${stamp.guide}, ${out.guide.priceGuides.length} prices, ${out.products?.products.length ?? 0} products, ${out.cards ? out.cards.pages.reduce((a, p) => a + p.results.length, 0) : 0} TCGplayer products, GBP ${out.fx?.gbp ?? '?'}`);
  if (problems.length) console.warn('Left out: ' + problems.join('; '));
}
main().catch(e => { console.error(e); process.exit(1); });
